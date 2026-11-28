import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** Личный токен шлюза: для CLI, скриптов и сервисных ролей. В базе только sha256 токена. */
export interface TokenRecord {
  id: number;
  personId: string;
  expiresAt: string;
  oauth?: boolean;
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function issueToken(db: DatabaseSync, personId: string, ttlDays: number, label?: string, now = new Date()) {
  const token = `cos_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(now.getTime() + ttlDays * 86_400_000).toISOString();
  const result = db.prepare("INSERT INTO tokens (person_id, token_hash, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(personId, sha256(token), label ?? null, now.toISOString(), expiresAt);
  return { token, id: Number(result.lastInsertRowid), expiresAt };
}

export function verifyToken(db: DatabaseSync, token: string, now = new Date()): TokenRecord | undefined {
  const row = db.prepare("SELECT id, person_id, expires_at, revoked_at FROM tokens WHERE token_hash = ? AND oauth_client_id IS NULL").get(sha256(token)) as
    | { id: number; person_id: string; expires_at: string; revoked_at: string | null }
    | undefined;
  if (!row || row.revoked_at || row.expires_at <= now.toISOString()) return undefined;
  return { id: row.id, personId: row.person_id, expiresAt: row.expires_at };
}

export function revokeToken(db: DatabaseSync, id: number, now = new Date()): boolean {
  return db.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now.toISOString(), id).changes > 0;
}

/** Отзывает все токены и OAuth-доступы человека: например, при увольнении. */
export function revokePerson(db: DatabaseSync, personId: string, now = new Date()): number {
  return Number(db.prepare("UPDATE tokens SET revoked_at = ? WHERE person_id = ? AND revoked_at IS NULL").run(now.toISOString(), personId).changes);
}

export function listTokens(db: DatabaseSync) {
  return db.prepare("SELECT id, person_id, label, created_at, expires_at, revoked_at, oauth_client_id IS NOT NULL AS oauth FROM tokens ORDER BY id").all() as Array<Record<string, unknown>>;
}
