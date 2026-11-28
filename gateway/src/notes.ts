import { parse, stringify } from "yaml";

/**
 * Заметка базы знаний: frontmatter YAML и тело Markdown. Правила те же, что у scripts/lint_brain.py базы (RULES.md).
 * Шлюз проверяет их перед каждой записью: заметка с ошибкой не попадает в базу.
 */

export interface Note {
  path: string;
  meta: Record<string, unknown>;
  body: string;
}

export const REQUIRED = ["id", "title", "access", "owner", "updated", "review_by"] as const;
export const KINDS = ["fact", "process", "decision", "glossary", "index", "desk"];
const ID = /^[a-z0-9][a-z0-9-]{5,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WORD_LIMIT = 2000;

const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseNote(path: string, text: string): Note {
  const match = FRONT.exec(text);
  if (!match) return { path, meta: {}, body: text };
  let meta: unknown;
  try {
    meta = parse(match[1] ?? "");
  } catch {
    meta = {};
  }
  return { path, meta: meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {}, body: match[2] ?? "" };
}

export const serializeNote = (meta: Record<string, unknown>, body: string) => `---\n${stringify(meta, { lineWidth: 0 }).trimEnd()}\n---\n${body.endsWith("\n") ? body : body + "\n"}`;

export const accessOf = (meta: Record<string, unknown>): string[] => (Array.isArray(meta.access) ? meta.access.map(String) : []);

/** YAML читает даты без кавычек как Date: приводим к ГГГГ-ММ-ДД. */
const dateText = (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === "string" ? value : "");

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)[-_][A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\b(?:password|passwd|pwd|secret|api[_-]?key|token)\s*[:=]\s*["']?[^\s"'`]{8,}/i,
];
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const PHONE = /(?<![\w-])\+?\d[\d ()-]{9,}\d(?![\w-])/;

/**
 * Проверки заметки перед записью. labels — допустимые метки access (public и группы roles.yaml).
 * allowedEmailDomains — домены почт, которые можно писать в тексте (почта компании). Возвращает список ошибок.
 */
export function lintNote(note: Note, labels: Set<string>, allowedEmailDomains: string[] = ["example.com"]): string[] {
  const errors: string[] = [];
  const { meta, body } = note;
  for (const field of REQUIRED) if (meta[field] === undefined || meta[field] === null || meta[field] === "") errors.push(`missing field ${field}`);
  if (meta.id !== undefined && !ID.test(String(meta.id))) errors.push("id: only a-z, 0-9 and -, 6 to 64 characters");
  const access = meta.access;
  if (access !== undefined && (!Array.isArray(access) || access.length === 0)) errors.push("access: a non-empty list is required");
  for (const label of accessOf(meta)) if (!labels.has(label)) errors.push(`access: unknown label ${label} (allowed: ${[...labels].join(", ")})`);
  if (accessOf(meta).includes("public") && accessOf(meta).length > 1) errors.push("access: public must be the only label");
  const updated = dateText(meta.updated);
  const review = dateText(meta.review_by);
  if (meta.updated !== undefined && !DATE.test(updated)) errors.push("updated: use YYYY-MM-DD");
  if (meta.review_by !== undefined && !DATE.test(review)) errors.push("review_by: use YYYY-MM-DD");
  if (DATE.test(updated) && DATE.test(review) && review < updated) errors.push("review_by is earlier than updated");
  const kind = meta.kind === undefined ? "fact" : String(meta.kind);
  if (!KINDS.includes(kind)) errors.push(`kind: one of ${KINDS.join(", ")}`);
  if (kind === "fact" && !/Как проверить:/.test(body)) errors.push("kind fact: add a line «Как проверить:» with a way to check the fact");
  if (kind !== "index" && kind !== "desk" && (body.match(/\S+/g) ?? []).length > WORD_LIMIT) errors.push(`body is longer than ${WORD_LIMIT} words: split the note`);
  const text = `${JSON.stringify(meta)}\n${body}`;
  if (SECRETS.some((re) => re.test(text))) errors.push("the note contains something like a secret (key, token or password): remove it");
  for (const m of text.matchAll(EMAIL)) if (!allowedEmailDomains.includes(m[1]!.toLowerCase())) errors.push("the note contains an e-mail address: write a person id instead");
  if (PHONE.test(body)) errors.push("the note contains a phone number: remove it");
  return [...new Set(errors)];
}
