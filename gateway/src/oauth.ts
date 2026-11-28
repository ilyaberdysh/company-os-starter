import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { LOOPBACK_HOSTS, type Config } from "./config.js";
import { logCall } from "./db.js";
import type { Person } from "./people.js";
import { RateLimiter } from "./rate-limit.js";
import { finishSso, newSsoLogin, ssoAuthUrl, ssoEnabled } from "./sso.js";
import type { TokenRecord } from "./tokens.js";

/**
 * Шлюз как сервер авторизации OAuth 2.1 для MCP-клиентов (спецификация MCP authorization).
 * 1. Клиент без токена получает 401 с WWW-Authenticate и читает /.well-known/oauth-protected-resource и /.well-known/oauth-authorization-server.
 * 2. POST /oauth/register: клиент регистрируется сам. Адрес возврата только из OAUTH_REDIRECT_URIS.
 * 3. GET /oauth/authorize: PKCE S256, заявка в базе, cookie привязывает заявку к браузеру, переход на вход SSO.
 * 4. /auth/sso/callback: человек найден по почте в people.yaml. Экран согласия показывает приложение и адрес возврата.
 * 5. POST /oauth/token: код (5 минут, один раз) с PKCE даёт access и refresh. Refresh меняется при каждом обновлении.
 *    Повтор старого refresh отзывает весь доступ. POST /oauth/revoke отзывает доступ.
 * Доступ (grant) — строка tokens с oauth_client_id. Её id пишется в журнал. В базе только хэши токенов и кодов.
 * Сервисные роли через OAuth не входят: у них личный токен (cli.ts).
 */

export interface OAuthDeps {
  config: Config;
  db: DatabaseSync;
  people: () => Map<string, Person>;
  fetchImpl?: typeof fetch;
}

const SCOPE = "mcp";
const ACCESS_PREFIX = "coa_";
const REFRESH_PREFIX = "cor_";
const BINDER_COOKIE = "cos_oauth";
const REQUEST_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const REUSE_GRACE_MS = 60_000;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];
const SYSTEM = { personId: "oauth", tokenId: 0, kind: "system" as const };

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = (prefix = "") => prefix + randomBytes(32).toString("base64url");
const iso = (ms: number) => new Date(ms).toISOString();
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const resource = (config: Config) => `${config.publicUrl}/mcp`;
const isLoopback = (url: URL) => url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const isOAuthAccessToken = (token: string) => token.startsWith(ACCESS_PREFIX);
export const canUseOAuth = (person: Person | undefined): person is Person => !!person && person.active && person.kind !== "service" && !!person.email;
export const wwwAuthenticate = (config: Config, invalidToken: boolean) =>
  `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"${invalidToken ? ', error="invalid_token"' : ""}`;

/** Адрес возврата из списка: точное совпадение. Loopback из списка подходит с любым портом. «/*» в конце — один сегмент пути. */
export function redirectAllowed(config: Config, uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.search || url.hash || url.username || url.password) return false;
  return config.oauthRedirectUris.some((entry) => {
    const allowed = new URL(entry);
    if (isLoopback(allowed) && !allowed.port) return isLoopback(url) && url.hostname === allowed.hostname && url.pathname === allowed.pathname;
    if (allowed.pathname.endsWith("/*")) {
      const prefix = allowed.pathname.slice(0, -1);
      return url.origin === allowed.origin && url.pathname.startsWith(prefix) && /^[A-Za-z0-9_-]+$/.test(url.pathname.slice(prefix.length));
    }
    return url.href === allowed.href;
  });
}

const sameRedirect = (registered: string, requested: string) => {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return isLoopback(a) && isLoopback(b) && a.hostname === b.hostname && a.pathname === b.pathname && !b.search;
  } catch {
    return false;
  }
};

export function verifyOAuthAccess(db: DatabaseSync, token: string, now = new Date()): TokenRecord | undefined {
  const row = db
    .prepare("SELECT t.grant_id, t.expires_at, g.person_id, g.revoked_at FROM oauth_tokens t JOIN tokens g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind = 'access'")
    .get(sha(token)) as { grant_id: number; expires_at: string; person_id: string; revoked_at: string | null } | undefined;
  if (!row || row.revoked_at || row.expires_at <= now.toISOString()) return undefined;
  return { id: row.grant_id, personId: row.person_id, expiresAt: row.expires_at, oauth: true };
}

export function revokeGrant(db: DatabaseSync, grantId: number, reason: string, now = Date.now()): boolean {
  const grant = db.prepare("SELECT person_id, oauth_client_id FROM tokens WHERE id = ? AND oauth_client_id IS NOT NULL AND revoked_at IS NULL").get(grantId) as { person_id: string; oauth_client_id: string } | undefined;
  db.prepare("DELETE FROM oauth_tokens WHERE grant_id = ?").run(grantId);
  if (!grant) return false;
  db.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?").run(iso(now), grantId);
  logCall(db, { started: now, personId: grant.person_id, tokenId: grantId, kind: "human", tool: "oauth_revoke", params: { client_id: grant.oauth_client_id, reason } });
  return true;
}

function prune(db: DatabaseSync, now: number) {
  db.prepare("DELETE FROM oauth_requests WHERE expires_at <= ?").run(iso(now));
  db.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").run(iso(now - 86_400_000));
  db.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?").run(iso(now));
}

interface ClientRow {
  client_id: string;
  secret_hash: string | null;
  name: string;
  redirect_uris: string;
}

interface RequestRow {
  state_hash: string;
  binder_hash: string;
  client_id: string;
  redirect_uri: string;
  client_state: string | null;
  code_challenge: string;
  sso_nonce: string;
  sso_verifier: string;
  person_id: string | null;
  expires_at: string;
}

const getClient = (db: DatabaseSync, id: string | null | undefined) =>
  id ? (db.prepare("SELECT client_id, secret_hash, name, redirect_uris FROM oauth_clients WHERE client_id = ?").get(id) as ClientRow | undefined) : undefined;

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-allow-methods": "GET, POST, OPTIONS" };

const json = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) =>
  void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...CORS, ...extra }).end(JSON.stringify(body));
const oauthError = (res: ServerResponse, status: number, error: string, description: string) => json(res, status, { error, error_description: description });

const page = (title: string, body: string) =>
  `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:520px;margin:10vh auto;padding:0 20px;color:#111}button{font:inherit;padding:8px 18px;margin-right:8px;border-radius:8px;border:1px solid #888;background:#fff;cursor:pointer}button.primary{background:#111;color:#fff;border-color:#111}.muted{color:#666;font-size:14px}.warn{background:#fff4d6;padding:8px 12px;border-radius:8px}</style></head><body>${body}</body></html>`;
const html = (res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}) =>
  void res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", ...extra }).end(body);
const errorPage = (res: ServerResponse, status: number, message: string) =>
  html(res, status, page("Подключение не удалось", `<h1>Подключение не удалось</h1><p>${esc(message)}</p><p class="muted">Закройте вкладку и начните подключение в приложении заново.</p>`));

const binderCookie = (value: string) => `${BINDER_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${REQUEST_TTL_MS / 1000}`;
const readBinder = (req: IncomingMessage) => new RegExp(`(?:^|;\\s*)${BINDER_COOKIE}=([^;]+)`).exec(req.headers.cookie ?? "")?.[1];
const binderOk = (req: IncomingMessage, row: RequestRow) => {
  const binder = readBinder(req);
  return !!binder && sameHash(sha(binder), row.binder_hash);
};

function toClient(res: ServerResponse, config: Config, redirectUri: string, params: Record<string, string | null | undefined>) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries({ ...params, iss: config.publicUrl })) if (value !== undefined && value !== null) url.searchParams.set(key, value);
  res.writeHead(303, { location: url.href, "cache-control": "no-store" }).end();
}

async function readText(req: IncomingMessage, limit = 16_000): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > limit) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Форма отправлена со страницы шлюза: защита экрана согласия от подделки запроса с другого сайта. */
function sameOrigin(req: IncomingMessage, publicUrl: string): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site) return site === "same-origin";
  return req.headers.origin === new URL(publicUrl).origin;
}

function clientFrom(db: DatabaseSync, req: IncomingMessage, form: URLSearchParams): ClientRow | undefined {
  let id = form.get("client_id");
  let given = form.get("client_secret");
  const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (basic) {
    const [user, ...rest] = Buffer.from(basic, "base64").toString("utf8").split(":");
    try {
      id = decodeURIComponent(user ?? "");
      given = decodeURIComponent(rest.join(":"));
    } catch {
      return undefined;
    }
  }
  const client = getClient(db, id);
  if (!client || (client.secret_hash && !(given && sameHash(sha(given), client.secret_hash)))) return undefined;
  return client;
}

function metadata(config: Config, path: string) {
  const base = config.publicUrl;
  if (path.startsWith("/.well-known/oauth-protected-resource")) return { resource: resource(config), authorization_servers: [base], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "Company OS" };
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
  };
}

async function register(req: IncomingMessage, res: ServerResponse, { db, config }: OAuthDeps, limiter: RateLimiter) {
  const now = Date.now();
  if (limiter.take(0, now) !== true) return oauthError(res, 429, "temporarily_unavailable", "too many client registrations, retry in a minute");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await readText(req)) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
  } catch {
    return oauthError(res, 400, "invalid_client_metadata", "body must be a JSON object");
  }
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === "string")) return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris: 1 to 10 strings");
  const denied = (uris as string[]).find((u) => !redirectAllowed(config, u));
  if (denied) {
    logCall(db, { started: now, ...SYSTEM, tool: "oauth_register", params: { client_name: body.client_name, redirect_uris: uris }, error: { code: "forbidden", message: "redirect_uri not allowed" } });
    return oauthError(res, 400, "invalid_redirect_uri", `redirect_uri is not allowed by this gateway: ${denied}`);
  }
  const method = body.token_endpoint_auth_method ?? "client_secret_basic";
  if (typeof method !== "string" || !AUTH_METHODS.includes(method)) return oauthError(res, 400, "invalid_client_metadata", `token_endpoint_auth_method: one of ${AUTH_METHODS.join(", ")}`);
  const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : "MCP-клиент";
  const clientId = `mcpc_${randomBytes(16).toString("base64url")}`;
  const clientSecret = method === "none" ? undefined : secret("cos_s_");
  prune(db, now);
  db.prepare("INSERT INTO oauth_clients (client_id, secret_hash, name, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)").run(clientId, clientSecret ? sha(clientSecret) : null, name, JSON.stringify(uris), iso(now));
  logCall(db, { started: now, ...SYSTEM, tool: "oauth_register", params: { client_id: clientId, client_name: name, redirect_uris: uris } });
  return json(res, 201, {
    client_id: clientId,
    client_id_issued_at: Math.floor(now / 1000),
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: method,
  });
}

function authorize(req: IncomingMessage, res: ServerResponse, { db, config }: OAuthDeps, url: URL) {
  const q = url.searchParams;
  const client = getClient(db, q.get("client_id"));
  if (!client) return errorPage(res, 400, "Приложение не зарегистрировано в шлюзе. Удалите подключение в приложении и добавьте его заново.");
  const registered = JSON.parse(client.redirect_uris) as string[];
  const redirectUri = q.get("redirect_uri") ?? (registered.length === 1 ? registered[0] : undefined);
  if (!redirectUri || !registered.some((r) => sameRedirect(r, redirectUri)) || !redirectAllowed(config, redirectUri)) return errorPage(res, 400, "Адрес возврата приложения не разрешён шлюзом.");
  const fail = (error: string, description: string) => toClient(res, config, redirectUri, { error, error_description: description, state: q.get("state") });
  if (q.get("response_type") !== "code") return fail("unsupported_response_type", "only response_type=code");
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
  const target = q.get("resource");
  if (target !== null && ![resource(config), config.publicUrl].includes(target.replace(/\/+$/, ""))) return fail("invalid_target", `resource must be ${resource(config)}`);
  const now = Date.now();
  prune(db, now);
  const binder = readBinder(req) ?? secret();
  const login = newSsoLogin(secret());
  db.prepare("INSERT INTO oauth_requests (state_hash, binder_hash, client_id, redirect_uri, client_state, code_challenge, sso_nonce, sso_verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    sha(login.state),
    sha(binder),
    client.client_id,
    redirectUri,
    q.get("state"),
    challenge,
    login.nonce,
    login.verifier,
    iso(now + REQUEST_TTL_MS),
  );
  res.writeHead(303, { location: ssoAuthUrl(config, login), "set-cookie": binderCookie(binder), "cache-control": "no-store" }).end();
}

async function callback(req: IncomingMessage, res: ServerResponse, deps: OAuthDeps, url: URL) {
  const { db, config } = deps;
  const now = Date.now();
  const stateHash = sha(url.searchParams.get("state") ?? "");
  const row = db.prepare("SELECT * FROM oauth_requests WHERE state_hash = ? AND person_id IS NULL").get(stateHash) as RequestRow | undefined;
  if (!row || row.expires_at <= iso(now)) return errorPage(res, 400, "Вход устарел или уже завершён.");
  if (!binderOk(req, row)) return errorPage(res, 400, "Вход начат в другом браузере. Начните подключение заново в этом браузере.");
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error") || !code) {
    db.prepare("DELETE FROM oauth_requests WHERE state_hash = ?").run(stateHash);
    return toClient(res, config, row.redirect_uri, { error: "access_denied", error_description: "sign-in was cancelled", state: row.client_state });
  }
  const result = await finishSso(config, deps.people(), code, { nonce: row.sso_nonce, verifier: row.sso_verifier }, deps.fetchImpl, now);
  const client = getClient(db, row.client_id);
  if (!result.ok || !client) {
    db.prepare("DELETE FROM oauth_requests WHERE state_hash = ?").run(stateHash);
    const error = result.ok ? "Приложение удалено из шлюза." : result.error;
    logCall(db, { started: now, ...SYSTEM, tool: "oauth_login", params: { client_id: row.client_id }, error: { code: "forbidden", message: error } });
    return errorPage(res, 403, error);
  }
  const person = result.person;
  const consent = secret();
  db.prepare("UPDATE oauth_requests SET person_id = ?, consent_hash = ?, expires_at = ? WHERE state_hash = ?").run(person.id, sha(consent), iso(now + REQUEST_TTL_MS), stateHash);
  const back = new URL(row.redirect_uri);
  const local = isLoopback(back);
  const where = local ? `программа на этом компьютере (${back.host})` : back.hostname;
  const body = `<h1>Подключение к Company OS</h1>
<p>Приложение <b>«${esc(client.name)}»</b> просит доступ к Company OS от вашего имени.</p>
<p>Вы: ${esc(person.name)}<br>Права: как у вашей роли, группы ${esc(person.groups.join(", ") || "нет")}<br>Вернёт в: <b>${esc(where)}</b></p>
${local ? '<p class="warn">Адрес возврата на этом компьютере. Разрешайте, только если вы сами сейчас подключаете шлюз в Claude Code, Codex или другой программе.</p>' : ""}
<form method="post" action="/oauth/consent"><input type="hidden" name="request" value="${consent}"><button class="primary" name="decision" value="allow">Разрешить</button><button name="decision" value="deny">Отказать</button></form>
<p class="muted">Доступ отзывается в настройках приложения или администратором шлюза.</p>`;
  html(res, 200, page("Подключение к Company OS", body), { "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${back.origin}; frame-ancestors 'none'` });
}

async function consent(req: IncomingMessage, res: ServerResponse, { db, config, people }: OAuthDeps) {
  const now = Date.now();
  if (!sameOrigin(req, config.publicUrl)) return errorPage(res, 403, "Форма согласия отправлена не со страницы шлюза.");
  const form = new URLSearchParams(await readText(req));
  const value = form.get("request") ?? "";
  const row = value ? (db.prepare("SELECT * FROM oauth_requests WHERE consent_hash = ?").get(sha(value)) as RequestRow | undefined) : undefined;
  if (!row || !row.person_id || row.expires_at <= iso(now)) return errorPage(res, 400, "Запрос на подключение устарел.");
  if (!binderOk(req, row)) return errorPage(res, 400, "Подключение начато в другом браузере.");
  db.prepare("DELETE FROM oauth_requests WHERE state_hash = ?").run(row.state_hash);
  const person = people().get(row.person_id);
  if (!canUseOAuth(person) || !getClient(db, row.client_id)) return errorPage(res, 403, "Доступ закрыт: человека или приложения больше нет в шлюзе.");
  if (form.get("decision") !== "allow") return toClient(res, config, row.redirect_uri, { error: "access_denied", error_description: "the user declined", state: row.client_state });
  const code = secret();
  db.prepare("INSERT INTO oauth_codes (code_hash, client_id, person_id, redirect_uri, code_challenge, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    sha(code),
    row.client_id,
    person.id,
    row.redirect_uri,
    row.code_challenge,
    iso(now),
    iso(now + CODE_TTL_MS),
  );
  toClient(res, config, row.redirect_uri, { code, state: row.client_state });
}

function issueTokens(db: DatabaseSync, config: Config, grantId: number, clientId: string, now: number) {
  const access = secret(ACCESS_PREFIX);
  const refresh = secret(REFRESH_PREFIX);
  const refreshUntil = iso(now + config.oauthRefreshTtlDays * 86_400_000);
  const insert = db.prepare("INSERT INTO oauth_tokens (token_hash, grant_id, client_id, kind, expires_at) VALUES (?, ?, ?, ?, ?)");
  insert.run(sha(access), grantId, clientId, "access", iso(now + config.oauthAccessTtlMinutes * 60_000));
  insert.run(sha(refresh), grantId, clientId, "refresh", refreshUntil);
  db.prepare("UPDATE tokens SET expires_at = ? WHERE id = ?").run(refreshUntil, grantId);
  return { access_token: access, token_type: "Bearer", expires_in: config.oauthAccessTtlMinutes * 60, refresh_token: refresh, scope: SCOPE };
}

function exchangeCode(res: ServerResponse, { db, config, people }: OAuthDeps, client: ClientRow, form: URLSearchParams, now: number) {
  const row = db.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").get(sha(form.get("code") ?? "")) as
    | { code_hash: string; client_id: string; person_id: string; redirect_uri: string; code_challenge: string; expires_at: string; used_at: string | null; grant_id: number | null }
    | undefined;
  const invalid = (description: string) => oauthError(res, 400, "invalid_grant", description);
  if (!row || row.client_id !== client.client_id) return invalid("unknown authorization code");
  if (row.used_at) {
    if (row.grant_id) revokeGrant(db, row.grant_id, "authorization code reuse", now);
    return invalid("authorization code already used");
  }
  if (row.expires_at <= iso(now)) return invalid("authorization code expired");
  const redirectUri = form.get("redirect_uri");
  if (redirectUri !== null && redirectUri !== row.redirect_uri) return invalid("redirect_uri does not match");
  const verifier = form.get("code_verifier") ?? "";
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || createHash("sha256").update(verifier).digest("base64url") !== row.code_challenge) return invalid("PKCE verification failed");
  const person = people().get(row.person_id);
  if (!canUseOAuth(person)) return invalid("this person has no access");
  if (db.prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").run(iso(now), row.code_hash).changes === 0) return invalid("authorization code already used");
  const label = `oauth: ${client.name} (${new URL(row.redirect_uri).hostname})`;
  const grantId = Number(
    db.prepare("INSERT INTO tokens (person_id, token_hash, label, created_at, expires_at, oauth_client_id) VALUES (?, ?, ?, ?, ?, ?)").run(person.id, sha(secret("grant_")), label, iso(now), iso(now), client.client_id)
      .lastInsertRowid,
  );
  db.prepare("UPDATE oauth_codes SET grant_id = ? WHERE code_hash = ?").run(grantId, row.code_hash);
  logCall(db, { started: now, personId: person.id, tokenId: grantId, kind: "human", tool: "oauth_grant", params: { client_id: client.client_id, client_name: client.name } });
  return json(res, 200, issueTokens(db, config, grantId, client.client_id, now));
}

function refresh(res: ServerResponse, { db, config, people }: OAuthDeps, client: ClientRow, form: URLSearchParams, now: number) {
  const hash = sha(form.get("refresh_token") ?? "");
  const row = db
    .prepare("SELECT t.grant_id, t.client_id, t.expires_at, t.used_at, g.person_id, g.revoked_at FROM oauth_tokens t JOIN tokens g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind = 'refresh'")
    .get(hash) as { grant_id: number; client_id: string; expires_at: string; used_at: string | null; person_id: string; revoked_at: string | null } | undefined;
  const invalid = (description: string) => oauthError(res, 400, "invalid_grant", description);
  if (!row || row.client_id !== client.client_id || row.revoked_at || row.expires_at <= iso(now)) return invalid("refresh token is invalid, expired or revoked");
  if (row.used_at && Date.parse(row.used_at) < now - REUSE_GRACE_MS) {
    revokeGrant(db, row.grant_id, "refresh token reuse", now);
    return invalid("refresh token already used: access revoked, sign in again");
  }
  if (!canUseOAuth(people().get(row.person_id))) return invalid("this person has no access");
  if (!row.used_at) db.prepare("UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?").run(iso(now), hash);
  return json(res, 200, issueTokens(db, config, row.grant_id, client.client_id, now));
}

async function token(req: IncomingMessage, res: ServerResponse, deps: OAuthDeps) {
  const form = new URLSearchParams(await readText(req));
  const client = clientFrom(deps.db, req, form);
  if (!client) return json(res, 401, { error: "invalid_client", error_description: "unknown client or wrong client secret" });
  const now = Date.now();
  prune(deps.db, now);
  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") return exchangeCode(res, deps, client, form, now);
  if (grantType === "refresh_token") return refresh(res, deps, client, form, now);
  return oauthError(res, 400, "unsupported_grant_type", "grant_type: authorization_code or refresh_token");
}

async function revoke(req: IncomingMessage, res: ServerResponse, { db }: OAuthDeps) {
  const form = new URLSearchParams(await readText(req));
  const client = clientFrom(db, req, form);
  if (!client) return json(res, 401, { error: "invalid_client", error_description: "unknown client or wrong client secret" });
  const row = db.prepare("SELECT grant_id, client_id FROM oauth_tokens WHERE token_hash = ?").get(sha(form.get("token") ?? "")) as { grant_id: number; client_id: string } | undefined;
  if (row && row.client_id === client.client_id) revokeGrant(db, row.grant_id, "revoked by the client");
  return json(res, 200, {});
}

const ROUTES: Record<string, "GET" | "POST"> = {
  "/.well-known/oauth-protected-resource": "GET",
  "/.well-known/oauth-protected-resource/mcp": "GET",
  "/.well-known/oauth-authorization-server": "GET",
  "/oauth/register": "POST",
  "/oauth/authorize": "GET",
  "/oauth/consent": "POST",
  "/oauth/token": "POST",
  "/oauth/revoke": "POST",
  "/auth/sso/callback": "GET",
};

/** Обработчик путей OAuth. Возвращает false для чужих путей. Без ключей SSO пути OAuth отвечают 404. */
export function oauthHandler(deps: OAuthDeps) {
  const registrations = new RateLimiter(30);
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const path = url.pathname;
    const method = ROUTES[path];
    if (!method) return false;
    if (!ssoEnabled(deps.config)) {
      json(res, 404, { error: "not found" });
      return true;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS).end();
      return true;
    }
    if (req.method !== method) {
      json(res, 405, { error: "method not allowed" });
      return true;
    }
    if (path.startsWith("/.well-known/")) json(res, 200, metadata(deps.config, path));
    else if (path === "/oauth/register") await register(req, res, deps, registrations);
    else if (path === "/oauth/authorize") authorize(req, res, deps, url);
    else if (path === "/oauth/consent") await consent(req, res, deps);
    else if (path === "/oauth/token") await token(req, res, deps);
    else if (path === "/oauth/revoke") await revoke(req, res, deps);
    else await callback(req, res, deps, url);
    return true;
  };
}
