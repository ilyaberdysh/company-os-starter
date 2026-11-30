/**
 * Настройки шлюза из переменных окружения. Полный список с описанием: .env.example и README.md шлюза.
 * Ошибка формата останавливает запуск: шлюз не стартует с непонятной настройкой.
 */

export const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** Адреса возврата MCP-клиентов по умолчанию: Claude (сайт, десктоп, телефон), ChatGPT и loopback для Claude Code, Codex и других CLI. */
export const DEFAULT_OAUTH_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://chatgpt.com/connector/oauth/*",
  "http://localhost/callback",
  "http://127.0.0.1/callback",
];

const GOOGLE = { issuer: "https://accounts.google.com", authUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token" };

export interface Config {
  port: number;
  /** Публичный адрес шлюза без слэша в конце, например https://os.example.com. */
  publicUrl: string;
  dbPath: string;
  brainDir: string;
  brainGitUrl?: string;
  skillsDir?: string;
  skillsGitUrl?: string;
  gitBranch: string;
  refreshSeconds: number;
  commitName: string;
  commitEmail: string;
  /** Вход через SSO (OIDC). По умолчанию Google. */
  sso: { issuer: string; authUrl: string; tokenUrl: string; clientId?: string; clientSecret?: string; allowedDomain?: string; google: boolean };
  oauthRedirectUris: string[];
  oauthAccessTtlMinutes: number;
  oauthRefreshTtlDays: number;
  humanRateLimitPerMinute: number;
  serviceRateLimitPerMinute: number;
  /** Ключ подписи разрешений на запись для сервисных ролей с write_mode: approval. Не короче 32 символов. */
  approvalSecret?: string;
  /** Полка агентов: репозиторий owner/name с кодом агентов и токен только для чтения. Без них блок «Последние изменения» пишет «история не подключена». */
  agentHistoryRepo?: string;
  agentHistoryToken?: string;
  crmBaseUrl?: string;
  crmApiKey?: string;
}

const int = (env: NodeJS.ProcessEnv, name: string, fallback: number) => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be an integer greater than 0`);
  return value;
};

const optional = (value: string | undefined) => (value && value.trim() ? value.trim() : undefined);

function checkUrl(name: string, raw: string, allowLoopbackHttp: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name}: not a URL: ${raw}`);
  }
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== "https:" && !(allowLoopbackHttp && loopback)) throw new Error(`${name}: only https (or http on localhost): ${raw}`);
  if (url.search || url.hash || url.username || url.password) throw new Error(`${name}: no query, fragment or credentials: ${raw}`);
  return url;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = checkUrl("PUBLIC_URL", optional(env.PUBLIC_URL) ?? "http://localhost:3000", true).href.replace(/\/+$/, "");
  const redirects = optional(env.OAUTH_REDIRECT_URIS)?.split(",").map((u) => u.trim()).filter(Boolean) ?? DEFAULT_OAUTH_REDIRECT_URIS;
  for (const uri of redirects) checkUrl("OAUTH_REDIRECT_URIS", uri.replace(/\*$/, "x"), true);
  const issuer = optional(env.SSO_ISSUER) ?? GOOGLE.issuer;
  const google = issuer === GOOGLE.issuer;
  const authUrl = optional(env.SSO_AUTH_URL) ?? (google ? GOOGLE.authUrl : undefined);
  const tokenUrl = optional(env.SSO_TOKEN_URL) ?? (google ? GOOGLE.tokenUrl : undefined);
  if (!authUrl || !tokenUrl) throw new Error("SSO_AUTH_URL and SSO_TOKEN_URL are required when SSO_ISSUER is not Google");
  const approvalSecret = optional(env.APPROVAL_SECRET);
  if (approvalSecret && approvalSecret.length < 32) throw new Error("APPROVAL_SECRET must be at least 32 characters");
  const agentHistoryRepo = optional(env.AGENT_HISTORY_REPO);
  if (agentHistoryRepo && !/^[\w.-]+\/[\w.-]+$/.test(agentHistoryRepo)) throw new Error("AGENT_HISTORY_REPO must look like owner/name");
  const crmBaseUrl = optional(env.CRM_BASE_URL);
  if (crmBaseUrl) checkUrl("CRM_BASE_URL", crmBaseUrl, false);
  return {
    port: int(env, "PORT", 3000),
    publicUrl,
    dbPath: optional(env.DB_PATH) ?? "./gateway.db",
    brainDir: optional(env.BRAIN_DIR) ?? "./data/brain",
    brainGitUrl: optional(env.BRAIN_GIT_URL),
    skillsDir: optional(env.SKILLS_DIR),
    skillsGitUrl: optional(env.SKILLS_GIT_URL),
    gitBranch: optional(env.GIT_BRANCH) ?? "main",
    refreshSeconds: int(env, "REFRESH_SECONDS", 60),
    commitName: optional(env.COMMIT_NAME) ?? "Company OS Gateway",
    commitEmail: optional(env.COMMIT_EMAIL) ?? "gateway@example.com",
    sso: { issuer, authUrl, tokenUrl, clientId: optional(env.SSO_CLIENT_ID), clientSecret: optional(env.SSO_CLIENT_SECRET), allowedDomain: optional(env.SSO_ALLOWED_DOMAIN)?.toLowerCase(), google },
    oauthRedirectUris: redirects,
    oauthAccessTtlMinutes: int(env, "OAUTH_ACCESS_TTL_MINUTES", 60),
    oauthRefreshTtlDays: int(env, "OAUTH_REFRESH_TTL_DAYS", 30),
    humanRateLimitPerMinute: int(env, "HUMAN_RATE_LIMIT_PER_MINUTE", 120),
    serviceRateLimitPerMinute: int(env, "SERVICE_RATE_LIMIT_PER_MINUTE", 600),
    approvalSecret,
    agentHistoryRepo,
    agentHistoryToken: optional(env.AGENT_HISTORY_TOKEN),
    crmBaseUrl,
    crmApiKey: optional(env.CRM_API_KEY),
  };
}
