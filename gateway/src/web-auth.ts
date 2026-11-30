import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.js";
import type { Person } from "./people.js";
import { finishSso, newSsoLogin, ssoAuthUrl, ssoEnabled } from "./sso.js";
import { esc, html, page } from "./web.js";

/**
 * Вход человека на веб-страницы шлюза (полка агентов) через тот же SSO, что у OAuth для MCP-клиентов.
 * GET /login: заявка в базе, cookie привязывает её к браузеру, переход на вход SSO.
 * GET /auth/sso/callback: общий адрес возврата. Заявку веб-входа шлюз узнаёт по state. Чужой state идёт дальше, в oauth.ts.
 * Человек должен быть в people.yaml, активен и не быть сервисной ролью. Сессия живёт 8 часов, в базе только хеш её токена.
 * POST /logout закрывает сессию.
 */

export interface WebDeps {
  config: Config;
  db: DatabaseSync;
  people: () => Map<string, Person>;
  fetchImpl?: typeof fetch;
}

const SESSION_COOKIE = "cos_session";
const LOGIN_COOKIE = "cos_web_login";
const LOGIN_TTL_MS = 10 * 60_000;
export const SESSION_TTL_MS = 8 * 3_600_000;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const iso = (ms: number) => new Date(ms).toISOString();
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cookieOf = (req: IncomingMessage, name: string) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie ?? "")?.[1];
const setCookie = (config: Config, name: string, value: string, maxAgeSeconds: number) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${config.publicUrl.startsWith("https:") ? "; Secure" : ""}`;

const refuse = (res: ServerResponse, status: number, message: string) =>
  html(res, status, page("Вход не удался", `<h1>Вход не удался</h1><p>${esc(message)}</p><p><a href="/login">Войти заново</a></p>`));

/** Человек текущей веб-сессии или undefined. Человека, закрытого в people.yaml, сессия не пускает. */
export function sessionPerson({ db, people }: WebDeps, req: IncomingMessage, now = Date.now()): Person | undefined {
  const token = cookieOf(req, SESSION_COOKIE);
  if (!token) return undefined;
  const row = db.prepare("SELECT person_id, expires_at FROM web_sessions WHERE token_hash = ?").get(sha(token)) as { person_id: string; expires_at: string } | undefined;
  if (!row || row.expires_at <= iso(now)) return undefined;
  const person = people().get(row.person_id);
  return person?.active && person.kind !== "service" ? person : undefined;
}

function login(res: ServerResponse, { db, config }: WebDeps) {
  const now = Date.now();
  db.prepare("DELETE FROM web_logins WHERE expires_at <= ?").run(iso(now));
  const binder = secret();
  const request = newSsoLogin(secret());
  db.prepare("INSERT INTO web_logins (state_hash, binder_hash, nonce, verifier, expires_at) VALUES (?, ?, ?, ?, ?)").run(sha(request.state), sha(binder), request.nonce, request.verifier, iso(now + LOGIN_TTL_MS));
  res.writeHead(303, { location: ssoAuthUrl(config, request), "set-cookie": setCookie(config, LOGIN_COOKIE, binder, LOGIN_TTL_MS / 1000), "cache-control": "no-store" }).end();
}

async function callback(req: IncomingMessage, res: ServerResponse, deps: WebDeps, url: URL): Promise<boolean> {
  const { db, config } = deps;
  const stateHash = sha(url.searchParams.get("state") ?? "");
  const row = db.prepare("SELECT binder_hash, nonce, verifier, expires_at FROM web_logins WHERE state_hash = ?").get(stateHash) as { binder_hash: string; nonce: string; verifier: string; expires_at: string } | undefined;
  if (!row) return false;
  const now = Date.now();
  db.prepare("DELETE FROM web_logins WHERE state_hash = ?").run(stateHash);
  const binder = cookieOf(req, LOGIN_COOKIE);
  if (row.expires_at <= iso(now)) refuse(res, 400, "Вход устарел.");
  else if (!binder || !same(sha(binder), row.binder_hash)) refuse(res, 400, "Вход начат в другом браузере.");
  else if (!url.searchParams.get("code")) refuse(res, 400, "Вход отменён.");
  else {
    const result = await finishSso(config, deps.people(), url.searchParams.get("code")!, { nonce: row.nonce, verifier: row.verifier }, deps.fetchImpl, now);
    if (!result.ok) refuse(res, 403, result.error);
    else {
      const token = secret();
      db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").run(iso(now));
      db.prepare("INSERT INTO web_sessions (token_hash, person_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(sha(token), result.person.id, iso(now), iso(now + SESSION_TTL_MS));
      res.writeHead(303, { location: "/agents", "set-cookie": [setCookie(config, SESSION_COOKIE, token, SESSION_TTL_MS / 1000), setCookie(config, LOGIN_COOKIE, "", 0)], "cache-control": "no-store" }).end();
    }
  }
  return true;
}

/** Обработчик /login, /logout и веб-ветки /auth/sso/callback. Возвращает false для чужих путей. */
export function webAuthHandler(deps: WebDeps) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const path = url.pathname;
    if (path !== "/login" && path !== "/logout" && path !== "/auth/sso/callback") return false;
    if (path === "/auth/sso/callback") return req.method === "GET" && ssoEnabled(deps.config) ? callback(req, res, deps, url) : false;
    if (!ssoEnabled(deps.config)) {
      refuse(res, 404, "Вход не настроен: у шлюза нет SSO_CLIENT_ID и SSO_CLIENT_SECRET.");
      return true;
    }
    if (path === "/login" && req.method === "GET") login(res, deps);
    else if (path === "/logout" && req.method === "POST") {
      const token = cookieOf(req, SESSION_COOKIE);
      if (token) deps.db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").run(sha(token));
      res.writeHead(303, { location: "/login", "set-cookie": setCookie(deps.config, SESSION_COOKIE, "", 0), "cache-control": "no-store" }).end();
    } else refuse(res, 405, "Метод не разрешён.");
    return true;
  };
}
