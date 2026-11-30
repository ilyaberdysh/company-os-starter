import { randomInt } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ToolError } from "./errors.js";
import type { Person } from "./people.js";
import { sha256 } from "./tokens.js";

/**
 * Единое подтверждение записи: одно «да» человека — один вызов — один код — один коммит.
 * 1. Предпросмотр: вызов brain_write без confirm. Шлюз проверяет все правки вызова, ничего не пишет и выдаёт один код на все правки.
 * 2. Человек видит сводку и отвечает «да» в чате.
 * 3. Повтор того же вызова с confirm: код. Шлюз заново считает правки и сверяет их с предпросмотром.
 * Код привязан к автору и к каждой правке: файл, действие, версия файла до правки и хеш изменения.
 * Код действует 10 минут и один раз. В базе только хеш кода. Файл изменился после предпросмотра: нужен новый предпросмотр.
 * Несколько правок одним «да» — это несколько правок в одном вызове (edits): одна сводка, один код, один коммит.
 */

export const CONFIRM_TTL_MS = 10 * 60_000;
/** Сколько правок принимает один вызов с edits. */
export const MAX_EDITS = 20;

/** Одна правка под кодом. base: хеш файла до правки. change: хеш пути и нового текста. */
export interface ConfirmItem {
  path: string;
  action: string;
  base: string;
  change: string;
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => {
  const chars = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
};
const hashOf = (code: string) => sha256(code.toUpperCase().replace(/[^A-Z0-9]/g, ""));

/** Новый код на все правки вызова. */
export function issueCode(db: DatabaseSync, person: Person, items: ConfirmItem[], now = Date.now()): { code: string; expires_at: string } {
  const code = newCode();
  const expiresAt = new Date(now + CONFIRM_TTL_MS).toISOString();
  db.prepare("INSERT INTO confirmations (code_hash, person_id, items, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(hashOf(code), person.id, JSON.stringify(items), new Date(now).toISOString(), expiresAt);
  return { code, expires_at: expiresAt };
}

/**
 * Сверяет повтор с предпросмотром и гасит код перед записью.
 * Код чужой, использован, просрочен или выдан для другого изменения: forbidden. Файл изменился после предпросмотра: conflict.
 * Гонку двух повторов решает UPDATE ... WHERE used_at IS NULL: код гасит только первый.
 */
export function redeemCode(db: DatabaseSync, person: Person, code: string, items: ConfirmItem[], now = Date.now()): { code_age_s: number } {
  const row = db.prepare("SELECT person_id, items, created_at, expires_at, used_at FROM confirmations WHERE code_hash = ?").get(hashOf(code)) as
    | { person_id: string; items: string; created_at: string; expires_at: string; used_at: string | null }
    | undefined;
  if (!row || row.person_id !== person.id) throw new ToolError("forbidden", "unknown confirm code. Make a new preview");
  if (row.used_at) throw new ToolError("forbidden", "this confirm code is already used. Make a new preview");
  if (row.expires_at <= new Date(now).toISOString()) throw new ToolError("forbidden", "the confirm code expired. Make a new preview");
  const saved = JSON.parse(row.items) as ConfirmItem[];
  const same = saved.length === items.length && items.every((item, i) => item.path === saved[i]!.path && item.action === saved[i]!.action && item.change === saved[i]!.change);
  if (!same) throw new ToolError("forbidden", "the confirm code is for another change. Make a new preview");
  if (items.some((item, i) => item.base !== saved[i]!.base)) throw new ToolError("conflict", "a note changed after the preview. Make a new preview");
  if (db.prepare("UPDATE confirmations SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").run(new Date(now).toISOString(), hashOf(code)).changes === 0) throw new ToolError("forbidden", "this confirm code is already used");
  return { code_age_s: Math.max(0, Math.round((now - Date.parse(row.created_at)) / 1000)) };
}
