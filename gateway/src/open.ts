import { z } from "zod";
import { ToolError } from "./errors.js";
import type { Person } from "./people.js";
import type { Skills } from "./skills.js";

/**
 * open(path): меню среды для роли вызывающего. Читает скиллы и правила из репозитория скиллов и описания операций шлюза.
 * Пути: "" (корень), AGENTS.md, skills/, skills/<отдел>, skills/<отдел>/<скилл>, skills/<отдел>/<скилл>/<файл>, tools/, tools/<имя>.
 * База знаний здесь не открывается: для неё есть brain_search и brain_read.
 * Каждый ответ кончается строкой «Дальше: …» с подсказкой следующего шага. Видимость скиллов задаёт skills.ts.
 */

export interface OpenContext {
  person: Person;
  skills?: Skills;
  /** Операции, доступные роли: имя, описание и схема аргументов. Передаёт tools.ts. */
  operations: Array<{ name: string; description: string; summary?: string; schema: z.ZodRawShape }>;
}

const open = (path: string) => `open("${path}")`;
const next = (...hints: string[]) => `\nДальше: ${hints.join("; ")}.`;
const notFound = (path: string, hint: string) => new ToolError("not_found", `${path}: not found or no access. ${hint}`);
const firstSentence = (text: string) => /^[\s\S]*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
const FILE_CHARS = 100_000;

function parsePath(raw: string): string[] {
  const segments = raw.trim().replace(/^\.?\/+/, "").replace(/\/+$/, "").split("/").filter((_, i, all) => all.length > 1 || all[0] !== "");
  if (segments.some((s) => s === "" || s === "." || s === "..")) throw new ToolError("invalid_input", `bad path "${raw}": no empty segments, "." or ".."`);
  return segments;
}

const skillsOf = (ctx: OpenContext) => {
  if (!ctx.skills) throw new ToolError("not_configured", "skills are not connected: SKILLS_DIR is not set on the gateway");
  return ctx.skills;
};

const skillLine = (s: { name: string; description: string }) => `  ${s.name} — ${s.description || "без описания"}`;

async function root(ctx: OpenContext): Promise<string> {
  const { person } = ctx;
  const lines = [`Company OS: меню для ${person.name} (группы: ${person.groups.join(", ") || "нет"}).`, "Путь передавайте в open, операции вызывайте через run.", ""];
  const hints: string[] = [];
  const skills = ctx.skills ? await ctx.skills.visible(person).catch(() => undefined) : undefined;
  if (ctx.skills && (await ctx.skills.agentsMd().catch(() => undefined))) {
    lines.push("AGENTS.md — правила компании для агента, прочитайте в начале работы");
    hints.push(`${open("AGENTS.md")} — правила`);
  }
  lines.push(skills ? `skills/ — скиллы по вашей роли: ${skills.length}` : "skills/ — недоступно: скиллы не подключены");
  if (skills) hints.push(`${open("skills/")} — найти скилл под задачу`);
  lines.push(`tools/ — операции шлюза: ${ctx.operations.map((o) => o.name).join(", ")}`);
  hints.push(`${open("tools/")} — что умеет шлюз`);
  return lines.join("\n") + "\n" + next(...hints);
}

async function agents(ctx: OpenContext): Promise<string> {
  const text = await skillsOf(ctx).agentsMd();
  if (!text) throw notFound("AGENTS.md", `Корень: ${open("")}.`);
  return `AGENTS.md: правила компании для агента.\n-----\n${text}\n-----` + next(`${open("skills/")} — скиллы`);
}

async function openSkills(rest: string[], ctx: OpenContext): Promise<string> {
  const visible = await skillsOf(ctx).visible(ctx.person);
  const [department, name, ...file] = rest;
  if (!department) {
    if (!visible.length) return "skills/: вам не доступен ни один скилл. Доступ к отделам выдаёт администратор группами в people.yaml.";
    const lines = ["skills/: скиллы по отделам, видны вам."];
    for (const dept of [...new Set(visible.map((s) => s.department))]) lines.push("", `${dept}/`, ...visible.filter((s) => s.department === dept).map(skillLine));
    return lines.join("\n") + "\n" + next(`${open("skills/<отдел>/<скилл>")} — SKILL.md и список файлов`);
  }
  const inDepartment = visible.filter((s) => s.department === department);
  if (!inDepartment.length) throw notFound(`skills/${rest.join("/")}`, `Ваши скиллы: ${open("skills/")}.`);
  if (!name) return [`skills/${department}/`, ...inDepartment.map(skillLine)].join("\n") + "\n" + next(`${open(`skills/${inDepartment[0]!.name}`)} — SKILL.md скилла`);
  const skill = inDepartment.find((s) => s.name === `${department}/${name}`);
  if (!skill) throw notFound(`skills/${rest.join("/")}`, `Ваши скиллы: ${open("skills/")}.`);
  const read = await skillsOf(ctx).read(ctx.person, skill.name, file.join("/") || undefined);
  const content = read.content.length > FILE_CHARS ? read.content.slice(0, FILE_CHARS) : read.content;
  if (file.length) return `skills/${skill.name}/${read.file}\n-----\n${content.trim()}\n-----` + next(`назад к скиллу: ${open(`skills/${skill.name}`)}`);
  const lines = [`skills/${skill.name}: скилл отдела ${skill.department}${skill.owner ? `, владелец ${skill.owner}` : ""}.`, `Файлы (${open(`skills/${skill.name}/<файл>`)}):`, ...read.files.map((f) => `  ${f}`), "", "----- SKILL.md -----", content.trim(), "----- конец SKILL.md -----"];
  return lines.join("\n") + "\n" + next("следуйте SKILL.md", `файлы скилла: ${open(`skills/${skill.name}/<файл>`)}`, `операции шлюза: ${open("tools/")} и run`);
}

const jsonSchema = (schema: z.ZodRawShape) =>
  JSON.stringify(z.toJSONSchema(z.object(schema), { io: "input" }), (key, value) => (key === "$schema" || key === "additionalProperties" ? undefined : value));

function openTools(rest: string[], ctx: OpenContext): string {
  if (!rest.length) {
    const lines = [`tools/: операции шлюза для вашей роли (${ctx.operations.length}). Вызов: run({tool: "<имя>", args: {…}}).`];
    lines.push(...ctx.operations.map((o) => `  tools/${o.name} — ${o.summary ?? firstSentence(o.description)}`));
    return lines.join("\n") + "\n" + next(`${open("tools/<имя>")} — описание и схема аргументов`);
  }
  const name = rest.join("/");
  const operation = ctx.operations.find((o) => o.name === name);
  if (!operation) throw notFound(`tools/${name}`, `Список: ${open("tools/")}.`);
  return [`tools/${name}`, operation.description, `Аргументы (JSON Schema): ${jsonSchema(operation.schema)}`].join("\n") + "\n" + next(`вызов: run({tool: "${name}", args: {…}})`, `все операции: ${open("tools/")}`);
}

/** Ответ open(path): текст меню, карточки скилла, файла или операции. */
export async function openPath(raw: string, ctx: OpenContext): Promise<string> {
  const [section, ...rest] = parsePath(raw);
  if (!section) return root(ctx);
  if (section === "AGENTS.md" && !rest.length) return agents(ctx);
  if (section === "skills") return openSkills(rest, ctx);
  if (section === "tools") return openTools(rest, ctx);
  throw notFound(raw, `Разделы: AGENTS.md, skills/, tools/; корень: ${open("")}. Базу знаний ищите через brain_search.`);
}
