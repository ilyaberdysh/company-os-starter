// Наблюдатель: смотрит на итоговый текст правки и говорит «ок» или «нет» с причиной. Он не пишет и не подписывает.
// Правила работают без модели. Вопрос к модели из model.mjs идёт после правил и может только запретить.
import { callModel as defaultModel } from "./model.mjs";

const FORBIDDEN = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "приватный ключ"],
  [/\b(?:sk|ghp|xox[abp])[-_][A-Za-z0-9_-]{16,}/, "токен"],
  [/\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S{8,}/i, "секрет"],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/, "почта"],
  [/(?<![\w-])\+?\d[\d ()-]{9,}\d(?![\w-])/, "телефон"],
];

const accessOf = (text) => {
  const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  const block = /^access:(.*(?:\n[ \t]+.*)*)/m.exec(front)?.[1] ?? "";
  return (block.match(/(?<![\w-])[a-z0-9_][a-z0-9_-]*/g) ?? []).sort().join(",");
};

/** before: {access, content} из brain_read. after: итоговый текст файла из предпросмотра шлюза. */
export async function review({ path, before, after, comment, callModel = defaultModel }) {
  for (const [pattern, name] of FORBIDDEN) if (pattern.test(after)) return { ok: false, reason: `в тексте ${name}` };
  if (accessOf(after) !== [...before.access].sort().join(",")) return { ok: false, reason: "правка меняет метки access" };
  const body = after.replace(/^---\n[\s\S]*?\n---\n?/, "");
  if (body.trim().length < before.content.trim().length / 2) return { ok: false, reason: "правка удаляет больше половины текста: такие правки идут через PR" };
  const answer = await callModel({ role: "observer", note: before, before, after, task: { path, instruction: comment } });
  return /^\s*ок/i.test(answer) ? { ok: true } : { ok: false, reason: String(answer).slice(0, 300) };
}
