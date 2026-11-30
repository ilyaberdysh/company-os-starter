import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Brain } from "./brain.js";
import { loadConfig, type Config } from "./config.js";
import { openDb } from "./db.js";
import { GitRepo } from "./git.js";
import { createGateway } from "./server.js";
import { Skills } from "./skills.js";

/** Вымышленная компания для тестов: люди, роли, заметки и скиллы во временных git-репозиториях. */

export const PEOPLE = `people:
  - id: anna
    name: Анна Смирнова
    email: anna@example.com
    groups: [team, founders, admin]
  - id: boris
    name: Борис Ким
    email: boris@example.com
    groups: [team, sales]
  - id: vera
    name: Вера Орлова
    email: vera@example.com
    groups: [team, support]
    tools: [crm_deal]
  - id: gleb
    name: Глеб Титов
    email: gleb@example.com
    groups: [team]
    active: false
  - id: support-bot
    name: Бот поддержки
    kind: service
    groups: []
    tools: [brain_search, brain_read, brain_write, crm_deal]
  - id: help-writer
    name: Агент справки
    kind: service
    description: Готовит правки публичной справки.
    owner: Вера Орлова
    runs: контейнер на хостинге компании
    code_paths: [agents/help-writer, prompts/help-writer.md]
    groups: [support]
    write: [support/public]
    tools: [brain_search, brain_read, brain_write]
  - id: import-bot
    name: Импорт каталога
    kind: service
    groups: [team]
    write: [product/catalog]
    write_mode: direct
    tools: [brain_write]
`;

export const ROLES = `groups:
  team:
    description: все сотрудники
    write: [product]
  sales:
    write: [sales]
    tools: [crm_deal]
  support:
    write: [support]
  finance:
    write: []
  founders:
    write: ["*"]
  admin:
    tools: [calls_recent]
`;

export const note = (meta: Record<string, string>, body: string) =>
  `---\n${Object.entries(meta).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n${body}\n`;

const NOTES: Record<string, string> = {
  "product/features/booking-limits.md": note(
    { id: "n-booking-limits", title: "Лимиты бронирований", access: "[team]", owner: "anna", updated: "2026-01-10", review_by: "2026-07-10" },
    "Один клиент держит до 5 активных бронирований.\n\nКак проверить: откройте настройки тарифа в админке.",
  ),
  "support/public/reset-password.md": note(
    { id: "n-reset-password", title: "Как сбросить пароль", access: "[public]", owner: "vera", updated: "2026-01-10", review_by: "2026-07-10" },
    "Нажмите «Забыли пароль» на странице входа. Ссылка придёт на почту.\n\nКак проверить: пройдите сброс на тестовом аккаунте.",
  ),
  "sales/playbook/discovery-call.md": note(
    { id: "n-discovery-call", title: "Первый звонок с клиентом", access: "[sales]", owner: "boris", kind: "process", updated: "2026-01-10", review_by: "2026-07-10" },
    "1. Спросите о задаче клиента.\n2. Покажите бронирование на его данных.",
  ),
  "finance/budget/budget-process.md": note(
    { id: "n-budget-process", title: "Бюджет компании", access: "[finance]", owner: "anna", kind: "process", updated: "2026-01-10", review_by: "2026-07-10" },
    "Бюджет утверждают раз в квартал.",
  ),
};

const SKILLS: Record<string, string> = {
  "AGENTS.md": "# Правила для агента\n\n1. Работай только через инструменты шлюза.",
  "skills/common/brain-note/SKILL.md": "---\nname: brain-note\ndescription: Предложить заметку в базу знаний в конце задачи.\nowner: anna\n---\n\n# Заметка в базу\n",
  "skills/sales/call-prep/SKILL.md": "---\nname: call-prep\ndescription: Подготовка к звонку с клиентом по сделке из CRM.\nowner: boris\n---\n\n# Подготовка к звонку\n",
  "skills/sales/call-prep/references/questions.md": "Вопросы для звонка.\n",
  "skills/support/triage/SKILL.md": "---\nname: triage\ndescription: Разбор обращения клиента.\nowner: vera\n---\n\n# Разбор обращения\n",
};

export function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cos-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  git("init", "--quiet", "--initial-branch=main");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "init");
  return dir;
}

export const gitLog = (dir: string, format = "%s") => execFileSync("git", ["-C", dir, "log", `--format=${format}`], { encoding: "utf8" }).trim().split("\n");

export async function startGateway(overrides: Partial<Config> = {}, fetchImpl?: typeof fetch) {
  const brainDir = makeRepo({ "people.yaml": PEOPLE, "roles.yaml": ROLES, ...NOTES });
  const skillsDir = makeRepo(SKILLS);
  const config: Config = { ...loadConfig({}), brainDir, skillsDir, approvalSecret: randomBytes(32).toString("hex"), ...overrides };
  const brain = new Brain(new GitRepo(brainDir, { branch: "main", refreshMs: 0 }));
  await brain.sync(true);
  const skills = new Skills(new GitRepo(skillsDir, { branch: "main", refreshMs: 0 }));
  const db = openDb(":memory:");
  const server = createGateway({ config, db, brain, skills, fetchImpl });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const url = new URL("/mcp", base);
  const connect = async (token: string) => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return client;
  };
  const close = () => {
    server.close();
    rmSync(brainDir, { recursive: true, force: true });
    rmSync(skillsDir, { recursive: true, force: true });
  };
  return { db, config, brain, skills, base, url, brainDir, connect, close };
}

export const text = (result: unknown) => ((result as { content: Array<{ text: string }> }).content[0]?.text ?? "");
export const json = (result: unknown) => JSON.parse(text(result)) as Record<string, unknown>;
