import { DatabaseSync } from "node:sqlite";

/**
 * Локальная база шлюза (SQLite): токены, OAuth, веб-сессии полки, коды подтверждения записи и журнал вызовов.
 * В базе лежат только хэши токенов и кодов. Тексты заметок и коды в журнал не попадают.
 */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      person_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      oauth_client_id TEXT
    );
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      secret_hash TEXT,
      name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_requests (
      state_hash TEXT PRIMARY KEY,
      binder_hash TEXT NOT NULL,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      client_state TEXT,
      code_challenge TEXT NOT NULL,
      sso_nonce TEXT NOT NULL,
      sso_verifier TEXT NOT NULL,
      person_id TEXT,
      consent_hash TEXT,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      person_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      grant_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token_hash TEXT PRIMARY KEY,
      grant_id INTEGER NOT NULL,
      client_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    DROP TABLE IF EXISTS write_confirmations;
    CREATE TABLE IF NOT EXISTS confirmations (
      code_hash TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      items TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS web_logins (
      state_hash TEXT PRIMARY KEY,
      binder_hash TEXT NOT NULL,
      nonce TEXT NOT NULL,
      verifier TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_sessions (
      token_hash TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      person_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      token_id INTEGER NOT NULL,
      tool TEXT NOT NULL,
      params TEXT NOT NULL,
      status TEXT NOT NULL,
      error_code TEXT,
      error TEXT,
      duration_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS calls_ts ON calls (ts);
  `);
  return db;
}

export interface CallRecord {
  started: number;
  personId: string;
  kind: "human" | "service" | "system";
  tokenId: number;
  tool: string;
  params: unknown;
  error?: { code: string; message: string };
}

/** Одна строка журнала: кто, какой инструмент, с какими параметрами (уже без текстов и кодов), чем кончилось. */
export function logCall(db: DatabaseSync, call: CallRecord) {
  db.prepare("INSERT INTO calls (ts, person_id, kind, token_id, tool, params, status, error_code, error, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    new Date(call.started).toISOString(),
    call.personId,
    call.kind,
    call.tokenId,
    call.tool,
    JSON.stringify(call.params ?? {}),
    call.error ? "error" : "ok",
    call.error?.code ?? null,
    call.error?.message.slice(0, 1000) ?? null,
    Date.now() - call.started,
  );
}

export function recentCalls(db: DatabaseSync, limit: number, personId?: string) {
  const sql = "SELECT ts, person_id, kind, tool, params, status, error_code, duration_ms FROM calls";
  const rows = (personId ? db.prepare(sql + " WHERE person_id = ? ORDER BY id DESC LIMIT ?").all(personId, limit) : db.prepare(sql + " ORDER BY id DESC LIMIT ?").all(limit)) as Array<Record<string, unknown>>;
  return rows.map((r) => ({ ...r, params: JSON.parse(String(r.params)) as unknown }));
}

export interface AgentActivity {
  calls: number;
  errors: number;
  lastCallAt: string | null;
  byTool: Array<{ tool: string; calls: number }>;
}

/** Работа роли за days дней из журнала: вызовы, ошибки, последний вызов, вызовы по инструментам. Параметров и текстов ошибок здесь нет. */
export function agentActivity(db: DatabaseSync, personId: string, days: number, now = Date.now()): AgentActivity {
  const since = new Date(now - days * 86_400_000).toISOString();
  const total = db.prepare("SELECT COUNT(*) AS calls, COALESCE(SUM(status = 'error'), 0) AS errors, MAX(ts) AS last FROM calls WHERE person_id = ? AND ts >= ?").get(personId, since) as { calls: number; errors: number; last: string | null };
  const byTool = db.prepare("SELECT tool, COUNT(*) AS calls FROM calls WHERE person_id = ? AND ts >= ? GROUP BY tool ORDER BY calls DESC, tool LIMIT 10").all(personId, since) as Array<{ tool: string; calls: number }>;
  return { calls: total.calls, errors: total.errors, lastCallAt: total.last, byTool };
}

/** Последние вызовы роли без параметров и без текста ошибки: в них бывают данные клиентов. */
export function agentCalls(db: DatabaseSync, personId: string, limit = 10) {
  return db.prepare("SELECT ts, tool, status, error_code, duration_ms FROM calls WHERE person_id = ? ORDER BY id DESC LIMIT ?").all(personId, limit) as Array<{ ts: string; tool: string; status: string; error_code: string | null; duration_ms: number }>;
}
