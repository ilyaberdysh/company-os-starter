import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { checkApproval } from "./approval.js";
import { safePath, type Brain } from "./brain.js";
import type { Config } from "./config.js";
import { ToolError } from "./errors.js";
import { accessOf, lintNote, parseNote, serializeNote } from "./notes.js";
import { canRead, inZone, isService, readLabels, writeZones, type Person } from "./people.js";
import { sha256 } from "./tokens.js";

/**
 * Запись в базу знаний через шлюз.
 * Человек: вызов без confirm — предпросмотр (сводка и код), ничего не пишется. Вызов с кодом после явного «да» человека — коммит.
 * Код действует 10 минут и один раз. Он привязан к человеку, файлу, версии файла и самой правке.
 * Сервисная роль: write_mode direct — коммит сразу. write_mode approval (по умолчанию) — коммит только с подписью доверенного кода (approval.ts).
 * dry_run: только проверки, без кода и без записи.
 * Удаление, переименование, перенос и смена id идут только через PR в репозиторий базы.
 */

export interface WriteArgs {
  action?: "update" | "create";
  path: string;
  fields?: Record<string, unknown>;
  body?: string;
  comment: string;
  confirm?: string;
  dry_run?: boolean;
  approval?: string;
}

const CODE_TTL_MS = 10 * 60_000;
const today = (now: number) => new Date(now).toISOString().slice(0, 10);
const plusDays = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
const show = (value: unknown) => {
  const text = value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? "—" : text.length > 80 ? text.slice(0, 79) + "…" : text;
};

function summarize(action: string, path: string, before: Record<string, unknown> | undefined, after: Record<string, unknown>, bodyBefore: string | undefined, bodyAfter: string, comment: string): string {
  const lines = [`${action === "create" ? "Новая заметка" : "Правка заметки"}: ${path}`, `Название: ${show(after.title)}`, `Кто читает (access): ${accessOf(after).join(", ")}`];
  if (before) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) lines.push(`Поле ${key}: ${show(before[key])} → ${show(after[key])}`);
    }
  }
  const count = (text: string | undefined) => (text ? text.split("\n").length : 0);
  if (bodyBefore !== bodyAfter) lines.push(`Текст: было ${count(bodyBefore)} строк, стало ${count(bodyAfter)} строк`);
  lines.push(`Комментарий: ${comment}`);
  return lines.join("\n");
}

export async function brainWrite({ brain, db, config }: { brain: Brain; db: DatabaseSync; config: Config }, person: Person, args: WriteArgs, now = Date.now()) {
  await brain.sync();
  const path = safePath(args.path);
  const action = args.action ?? "update";
  const roles = brain.directory.roles;
  const labels = readLabels(person);
  const before = await brain.repo.read(path);
  const old = before === undefined ? undefined : parseNote(path, before);
  if (action === "update" && (!old || !canRead(accessOf(old.meta), labels))) throw new ToolError("not_found", "note not found or no access. A new note needs action: create");
  if (action === "create" && before !== undefined) throw new ToolError("conflict", "the note already exists: use action: update");
  if (action === "create" && !args.body) throw new ToolError("invalid_input", "action create needs body");

  const meta: Record<string, unknown> = old ? { ...old.meta } : { id: `n-${sha256(path).slice(0, 12)}` };
  for (const [key, value] of Object.entries(args.fields ?? {})) {
    if (key === "id" && old && value !== old.meta.id) throw new ToolError("forbidden", "the note id never changes. Ask for a PR in the knowledge base repository");
    if (value === null) delete meta[key];
    else meta[key] = value;
  }
  if (args.fields?.updated === undefined) meta.updated = today(now);
  if (typeof meta.updated === "string" && (meta.review_by === undefined || (args.fields?.review_by === undefined && String(meta.review_by) < meta.updated))) meta.review_by = plusDays(meta.updated, 180);
  const body = args.body ?? old!.body;
  const content = serializeNote(meta, body);
  if (content === before) throw new ToolError("invalid_input", "nothing changes");

  const zones = writeZones(person, roles);
  if (!inZone(zones, path)) throw new ToolError("forbidden", `${path} is outside your write folders (${zones.join(", ") || "none"}). Ask the owner of the folder`);
  const errors = lintNote(parseNote(path, content), brain.labels(), [config.sso.allowedDomain, "example.com"].filter((d): d is string => !!d));
  if (errors.length) throw new ToolError("invalid_input", `the note breaks RULES.md: ${errors.join("; ")}`);
  if (!canRead(accessOf(meta), labels)) throw new ToolError("forbidden", "after this change you cannot read the note: keep one of your labels in access");

  const summary = summarize(action, path, old?.meta, meta, old?.body, body, args.comment);
  const base = sha256(before ?? "");
  const change = sha256(`${path}\0${content}`);
  if (args.dry_run) return { status: "checked", written: false, path, summary, text: content };

  const commit = async (confirmedBy: string) => {
    const message = [`brain: ${action} ${path}`, "", args.comment, "", `Author: ${person.name} (${person.id})`, `Confirmed-by: ${confirmedBy}`, "Via: company-os gateway"].join("\n");
    const sha = await brain.repo.commit(path, content, before, message);
    await brain.sync();
    return { status: "applied", written: true, path, commit: sha };
  };

  if (isService(person)) {
    if (args.confirm) throw new ToolError("forbidden", "service roles cannot use confirm codes: a confirm code needs a person");
    if (person.write_mode === "direct") return commit("direct (service role)");
    if (!config.approvalSecret) throw new ToolError("not_configured", "APPROVAL_SECRET is not set: this service role cannot write");
    if (!args.approval) return { status: "needs_approval", written: false, path, summary, base, change, text: content };
    if (!checkApproval(config.approvalSecret, args.approval, { role: person.id, path, base, change }, now)) throw new ToolError("forbidden", "approval is invalid, expired or for another change");
    return commit("signed approval");
  }

  if (!args.confirm) {
    const code = randomBytes(5).toString("hex");
    const expiresAt = new Date(now + CODE_TTL_MS).toISOString();
    db.prepare("INSERT INTO write_confirmations (code_hash, person_id, path, base_hash, change_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(sha256(code), person.id, path, base, change, expiresAt);
    return {
      status: "preview",
      written: false,
      summary,
      confirm_code: code,
      expires_at: expiresAt,
      next: "Покажи summary человеку дословно и спроси «Применить?». Только после явного «да» повтори вызов с теми же параметрами и confirm: <код>.",
    };
  }
  const row = db.prepare("SELECT person_id, path, base_hash, change_hash, expires_at, used_at FROM write_confirmations WHERE code_hash = ?").get(sha256(args.confirm)) as
    | { person_id: string; path: string; base_hash: string; change_hash: string; expires_at: string; used_at: string | null }
    | undefined;
  if (!row || row.person_id !== person.id) throw new ToolError("forbidden", "unknown confirm code. Make a new preview");
  if (row.used_at) throw new ToolError("forbidden", "this confirm code is already used. Make a new preview");
  if (row.expires_at <= new Date(now).toISOString()) throw new ToolError("forbidden", "the confirm code expired. Make a new preview");
  if (row.path !== path || row.change_hash !== change) throw new ToolError("forbidden", "the confirm code is for another change. Make a new preview");
  if (row.base_hash !== base) throw new ToolError("conflict", "the note changed after the preview. Make a new preview");
  if (db.prepare("UPDATE write_confirmations SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").run(new Date(now).toISOString(), sha256(args.confirm)).changes === 0) throw new ToolError("forbidden", "this confirm code is already used");
  return commit("person, confirm code after preview");
}
