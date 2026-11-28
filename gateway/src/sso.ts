import { createHash, randomBytes } from "node:crypto";
import type { Config } from "./config.js";
import type { Person } from "./people.js";

/**
 * Вход человека через SSO компании (OpenID Connect, authorization code + PKCE). По умолчанию Google Workspace.
 * Другой провайдер OIDC (Microsoft Entra ID, Okta, Keycloak) задаётся переменными SSO_ISSUER, SSO_AUTH_URL, SSO_TOKEN_URL.
 * Шлюз меняет код на id_token прямо у token endpoint провайдера по HTTPS. Поэтому подпись токена не проверяется (OIDC Core 3.1.3.7).
 * Затем шлюз проверяет iss, aud, exp, nonce, подтверждённую почту и домен и ищет человека в people.yaml по почте.
 * Ключи SSO (SSO_CLIENT_ID, SSO_CLIENT_SECRET) есть только в окружении шлюза.
 */

export interface SsoLogin {
  state: string;
  nonce: string;
  verifier: string;
}

export const ssoEnabled = (config: Config) => !!config.sso.clientId && !!config.sso.clientSecret;
export const ssoRedirectUri = (config: Config) => `${config.publicUrl}/auth/sso/callback`;

export const newSsoLogin = (state: string): SsoLogin => ({ state, nonce: randomBytes(24).toString("base64url"), verifier: randomBytes(32).toString("base64url") });

export function ssoAuthUrl(config: Config, { state, nonce, verifier }: SsoLogin): string {
  const params = new URLSearchParams({
    client_id: config.sso.clientId!,
    redirect_uri: ssoRedirectUri(config),
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    prompt: "select_account",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  if (config.sso.google && config.sso.allowedDomain) params.set("hd", config.sso.allowedDomain);
  return `${config.sso.authUrl}?${params}`;
}

interface Claims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean | string;
  hd?: string;
}

/** Проверки claims id_token. Возвращает текст отказа или undefined. */
export function checkClaims(config: Config, claims: Claims, nonce: string, now = Date.now()): string | undefined {
  const issuers = config.sso.google ? ["https://accounts.google.com", "accounts.google.com"] : [config.sso.issuer];
  if (!claims.iss || !issuers.includes(claims.iss)) return "Токен выдан неизвестным провайдером.";
  if (!(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(config.sso.clientId)) return "Токен выдан для другого приложения.";
  if (!claims.exp || claims.exp * 1000 <= now) return "Токен просрочен. Войдите заново.";
  if (claims.nonce !== nonce) return "Вход не совпал с запросом. Войдите заново.";
  const email = claims.email?.toLowerCase();
  if (!email) return "Провайдер не передал почту.";
  if (claims.email_verified !== true && claims.email_verified !== "true") return "Почта не подтверждена у провайдера.";
  const domain = config.sso.allowedDomain;
  if (domain && !email.endsWith(`@${domain}`)) return `Вход только с почтой @${domain}.`;
  if (domain && config.sso.google && claims.hd?.toLowerCase() !== domain) return `Вход только с рабочим аккаунтом @${domain}.`;
  return undefined;
}

export type SsoResult = { ok: true; person: Person } | { ok: false; error: string };

/** Обмен кода на id_token, проверки и поиск человека по почте. Сервисная роль и неактивный человек не входят. */
export async function finishSso(config: Config, people: Map<string, Person>, code: string, login: Omit<SsoLogin, "state">, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<SsoResult> {
  let idToken: string | undefined;
  try {
    const res = await fetchImpl(config.sso.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: config.sso.clientId!, client_secret: config.sso.clientSecret!, redirect_uri: ssoRedirectUri(config), grant_type: "authorization_code", code_verifier: login.verifier }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { ok: false, error: "Провайдер входа не принял код. Попробуйте ещё раз." };
    idToken = ((await res.json()) as { id_token?: string }).id_token;
  } catch {
    return { ok: false, error: "Провайдер входа недоступен. Попробуйте позже." };
  }
  let claims: Claims;
  try {
    claims = JSON.parse(Buffer.from(idToken?.split(".")[1] ?? "", "base64url").toString("utf8")) as Claims;
  } catch {
    return { ok: false, error: "Провайдер входа вернул непонятный ответ." };
  }
  const refusal = checkClaims(config, claims, login.nonce, now);
  if (refusal) return { ok: false, error: refusal };
  const email = claims.email!.toLowerCase();
  const person = [...people.values()].find((p) => p.email === email);
  if (!person || !person.active || person.kind === "service") return { ok: false, error: "Этой почты нет в people.yaml. Попросите администратора добавить вас." };
  return { ok: true, person };
}
