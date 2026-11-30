import type { DatabaseSync } from "node:sqlite";
import { checkApproval } from "./approval.js";
import { safePath, type Brain } from "./brain.js";
import type { Config } from "./config.js";
import { issueCode, MAX_EDITS, redeemCode, type ConfirmItem } from "./confirm.js";
import { ToolError } from "./errors.js";
import { accessOf, lintNote, parseNote, serializeNote } from "./notes.js";
import { canRead, inZone, isService, readLabels, writeZones, type Person } from "./people.js";
import { sha256 } from "./tokens.js";

/**
 * Запись в базу знаний через шлюз.
 * Человек: вызов без confirm — предпросмотр (одна сводка и один код на все правки вызова), ничего не пишется.
 * Вызов с кодом после явного «да» человека — один коммит со всеми правками. Правки: поля одной правки в самом вызове или список edits.
 * Код действует 10 минут и один раз. Он привязан к человеку, к каждому файлу, версии файла и самой правке (confirm.ts).
 * Сервисная роль: write_mode direct — коммит сразу. write_mode approval (по умолчанию) — коммит только с подписью доверенного кода (approval.ts).
 * Сервисная роль пишет одну заметку за вызов: edits только для человека.
 * dry_run: только проверки, без кода и без записи.
 * Удаление, переименование, перенос и смена id идут только через PR в репозиторий базы.
 */

export interface NoteEdit {
  action?: "update" | "create";
  path: string;
  fields?: Record<string, unknown>;
  body?: string;
}

export interface WriteArgs extends Partial<NoteEdit> {
  edits?: NoteEdit[];
  comment: string;
  confirm?: string;
  dry_run?: boolean;
  approval?: string;
}

interface Planned {
  action: "update" | "create";
  path: string;
  before: string | undefined;
  content: string;
  summary: string;
  item: ConfirmItem;
}

interface Deps {
  brain: Brain;
  db: DatabaseSync;
  config: Config;
}

const today = (now: number) => new Date(now).toISOString().slice(0, 10);
const plusDays = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
const show = (value: unknown) => {
  const text = value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? "—" : text.length > 80 ? text.slice(0, 79) + "…" : text;
};

function summarize(action: string, path: string, before: Record<string, unknown> | undefined, after: Record<string, unknown>, bodyBefore: string | undefined, bodyAfter: string): string {
  const lines = [`${action === "create" ? "Новая заметка" : "Правка заметки"}: ${path}`, `Название: ${show(after.title)}`, `Кто читает (access): ${accessOf(after).join(", ")}`];
  if (before) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) lines.push(`Поле ${key}: ${show(before[key])} → ${show(after[key])}`);
    }
  }
  const count = (text: string | undefined) => (text ? text.split("\n").length : 0);
  if (bodyBefore !== bodyAfter) lines.push(`Текст: было ${count(bodyBefore)} строк, стало ${count(bodyAfter)} строк`);
  return lines.join("\n");
}

/** Проверки одной правки и её итоговый текст. Ничего не пишет. */
async function plan({ brain, config }: Deps, person: Person, edit: NoteEdit, now: number): Promise<Planned> {
  const path = safePath(edit.path);
  const action = edit.action ?? "update";
  const roles = brain.directory.roles;
  const labels = readLabels(person);
  const before = await brain.repo.read(path);
  const old = before === undefined ? undefined : parseNote(path, before);
  if (action === "update" && (!old || !canRead(accessOf(old.meta), labels))) throw new ToolError("not_found", "note not found or no access. A new note needs action: create");
  if (action === "create" && before !== undefined) throw new ToolError("conflict", "the note already exists: use action: update");
  if (action === "create" && !edit.body) throw new ToolError("invalid_input", "action create needs body");

  const meta: Record<string, unknown> = old ? { ...old.meta } : { id: `n-${sha256(path).slice(0, 12)}` };
  for (const [key, value] of Object.entries(edit.fields ?? {})) {
    if (key === "id" && old && value !== old.meta.id) throw new ToolError("forbidden", "the note id never changes. Ask for a PR in the knowledge base repository");
    if (value === null) delete meta[key];
    else meta[key] = value;
  }
  if (edit.fields?.updated === undefined) meta.updated = today(now);
  if (typeof meta.updated === "string" && (meta.review_by === undefined || (edit.fields?.review_by === undefined && String(meta.review_by) < meta.updated))) meta.review_by = plusDays(meta.updated, 180);
  const body = edit.body ?? old!.body;
  const content = serializeNote(meta, body);
  if (content === before) throw new ToolError("invalid_input", `nothing changes in ${path}`);

  const zones = writeZones(person, roles);
  if (!inZone(zones, path)) throw new ToolError("forbidden", `${path} is outside your write folders (${zones.join(", ") || "none"}). Ask the owner of the folder`);
  const errors = lintNote(parseNote(path, content), brain.labels(), [config.sso.allowedDomain, "example.com"].filter((d): d is string => !!d));
  if (errors.length) throw new ToolError("invalid_input", `${path} breaks RULES.md: ${errors.join("; ")}`);
  if (!canRead(accessOf(meta), labels)) throw new ToolError("forbidden", `after this change you cannot read ${path}: keep one of your labels in access`);

  return {
    action,
    path,
    before,
    content,
    summary: summarize(action, path, old?.meta, meta, old?.body, body),
    item: { path, action, base: sha256(before ?? ""), change: sha256(`${path}\0${content}`) },
  };
}

export async function brainWrite(deps: Deps, person: Person, args: WriteArgs, now = Date.now()) {
  const { brain, db, config } = deps;
  await brain.sync();
  const many = args.edits !== undefined;
  if (many && (args.path !== undefined || args.action !== undefined || args.fields !== undefined || args.body !== undefined)) throw new ToolError("invalid_input", "pass either the fields of one edit (path, fields, body) or edits, not both");
  if (many && (!args.edits!.length || args.edits!.length > MAX_EDITS)) throw new ToolError("invalid_input", `edits: from 1 to ${MAX_EDITS} edits`);
  if (many && isService(person)) throw new ToolError("invalid_input", "a service role writes one note per call: edits are for people");
  if (!many && !args.path) throw new ToolError("invalid_input", "path is required (or edits for several notes)");
  const edits: NoteEdit[] = many ? args.edits! : [{ action: args.action, path: args.path!, fields: args.fields, body: args.body }];

  const planned: Planned[] = [];
  for (const edit of edits) planned.push(await plan(deps, person, edit, now));
  const twice = planned.find((p, i) => planned.findIndex((o) => o.path === p.path) !== i);
  if (twice) throw new ToolError("invalid_input", `edits: ${twice.path} is passed twice. Put all changes of one note into one element`);

  const summary = many ? [`Правок: ${planned.length}`, ...planned.map((p, i) => `\n${i + 1}. ${p.summary}`), `\nКомментарий: ${args.comment}`].join("\n") : `${planned[0]!.summary}\nКомментарий: ${args.comment}`;
  const items = planned.map((p) => p.item);
  const listed = planned.map((p) => ({ action: p.action, path: p.path }));
  if (args.dry_run) {
    return many ? { status: "checked", written: false, edits: planned.map((p) => ({ path: p.path, summary: p.summary, text: p.content })) } : { status: "checked", written: false, path: planned[0]!.path, summary, text: planned[0]!.content };
  }

  const commit = async (confirmedBy: string) => {
    const head = many ? `brain: ${planned.length} edits` : `brain: ${planned[0]!.action} ${planned[0]!.path}`;
    const message = [head, ...(many ? ["", ...planned.map((p) => `- ${p.action} ${p.path}`)] : []), "", args.comment, "", `Author: ${person.name} (${person.id})`, `Confirmed-by: ${confirmedBy}`, "Via: company-os gateway"].join("\n");
    const sha = await brain.repo.commit(planned.map((p) => ({ path: p.path, content: p.content, before: p.before })), message);
    await brain.sync();
    return many ? { status: "applied", written: true, commit: sha, edits: listed } : { status: "applied", written: true, path: planned[0]!.path, commit: sha };
  };

  if (isService(person)) {
    const only = items[0]!;
    if (args.confirm) throw new ToolError("forbidden", "service roles cannot use confirm codes: a confirm code needs a person");
    if (person.write_mode === "direct") return commit("direct (service role)");
    if (!config.approvalSecret) throw new ToolError("not_configured", "APPROVAL_SECRET is not set: this service role cannot write");
    if (!args.approval) return { status: "needs_approval", written: false, path: only.path, summary, base: only.base, change: only.change, text: planned[0]!.content };
    if (!checkApproval(config.approvalSecret, args.approval, { role: person.id, path: only.path, base: only.base, change: only.change }, now)) throw new ToolError("forbidden", "approval is invalid, expired or for another change");
    return commit("signed approval");
  }

  if (!args.confirm) {
    const { code, expires_at } = issueCode(db, person, items, now);
    return {
      status: "preview",
      written: false,
      ...(many ? { edits: listed } : {}),
      summary,
      confirm_code: code,
      expires_at,
      next: `Покажи summary человеку дословно и спроси «Применить${many ? ` все ${planned.length}` : ""}?». Только после явного «да» повтори вызов с теми же параметрами и confirm: <код>. «Да» подтверждает только этот вызов.`,
    };
  }
  const { code_age_s } = redeemCode(db, person, args.confirm, items, now);
  return commit(`person, confirm code after preview (${planned.length === 1 ? "one edit" : `${planned.length} edits`}, ${code_age_s}s after the preview)`);
}
