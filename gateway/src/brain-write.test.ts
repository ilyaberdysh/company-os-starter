import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { signApproval } from "./approval.js";
import { brainWrite, type WriteArgs } from "./brain-write.js";
import { ToolError } from "./errors.js";
import { gitLog, startGateway } from "./test-util.js";

let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
afterEach(() => gateway?.close());

const PATH = "product/features/booking-limits.md";
const write = (id: string, args: Partial<WriteArgs>) =>
  brainWrite({ brain: gateway!.brain, db: gateway!.db, config: gateway!.config }, gateway!.brain.directory.people.get(id)!, { path: PATH, comment: "уточнение лимита", ...args } as WriteArgs);
const code = (result: unknown) => (result as { confirm_code: string }).confirm_code;
const rejects = async (promise: Promise<unknown>, codeName: string, message?: RegExp) => {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(ToolError);
  expect((error as ToolError).code).toBe(codeName);
  if (message) expect((error as ToolError).message).toMatch(message);
};

describe("brain_write for people: preview, then a confirm code", () => {
  it("previews without writing, then commits with the code once", async () => {
    gateway = await startGateway();
    const commits = gitLog(gateway.brainDir).length;
    const preview = (await write("boris", { body: "Один клиент держит до 7 активных бронирований.\n\nКак проверить: откройте настройки тарифа." })) as Record<string, unknown>;
    expect(preview.status).toBe("preview");
    expect(preview.written).toBe(false);
    expect(String(preview.summary)).toContain(PATH);
    expect(gitLog(gateway.brainDir)).toHaveLength(commits);

    const args = { body: "Один клиент держит до 7 активных бронирований.\n\nКак проверить: откройте настройки тарифа.", confirm: code(preview) };
    const applied = (await write("boris", args)) as Record<string, unknown>;
    expect(applied.status).toBe("applied");
    expect(readFileSync(join(gateway.brainDir, PATH), "utf8")).toContain("до 7 активных");
    expect(gitLog(gateway.brainDir, "%B").join("\n")).toMatch(/Author: Борис Ким \(boris\)/);
    await rejects(write("boris", args), "invalid_input", /nothing changes/);
  });

  it("accepts a code once, even when the same change becomes possible again", async () => {
    gateway = await startGateway();
    const original = readFileSync(join(gateway.brainDir, PATH), "utf8");
    const body = "Новый текст.\n\nКак проверить: откройте настройки тарифа.";
    const preview = await write("boris", { body });
    await write("boris", { body, confirm: code(preview) });
    writeFileSync(join(gateway.brainDir, PATH), original);
    await rejects(write("boris", { body, confirm: code(preview) }), "forbidden", /already used/);
  });

  it("refuses a code of another person and a code for another change", async () => {
    gateway = await startGateway();
    const body = "Новый текст.\n\nКак проверить: откройте настройки тарифа.";
    const preview = await write("boris", { body });
    await rejects(write("vera", { body, confirm: code(preview) }), "forbidden", /unknown confirm code/);
    await rejects(write("boris", { body: body + " Ещё.", confirm: code(preview) }), "forbidden", /another change/);
  });

  it("refuses the code when the note changed after the preview", async () => {
    gateway = await startGateway();
    const body = "Новый текст.\n\nКак проверить: откройте настройки тарифа.";
    const preview = await write("boris", { body });
    writeFileSync(join(gateway.brainDir, PATH), readFileSync(join(gateway.brainDir, PATH), "utf8") + "\nПравка руками.\n");
    await rejects(write("boris", { body, confirm: code(preview) }), "conflict");
  });

  it("dry_run checks and returns the text without a code", async () => {
    gateway = await startGateway();
    const result = (await write("boris", { fields: { title: "Лимиты" }, dry_run: true })) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "checked", written: false });
    expect(result.confirm_code).toBeUndefined();
    expect(String(result.text)).toContain("title: Лимиты");
  });

  it("refuses writes outside the write folders, unreadable results, id changes and rule violations", async () => {
    gateway = await startGateway();
    await rejects(write("vera", { path: "sales/playbook/discovery-call.md", fields: { title: "X" } }), "not_found");
    await rejects(write("boris", { path: "support/public/reset-password.md", fields: { title: "X" } }), "forbidden", /outside your write folders/);
    await rejects(write("boris", { fields: { access: ["finance"] } }), "forbidden", /cannot read/);
    await rejects(write("anna", { fields: { id: "n-other-id" } }), "forbidden", /id never changes/);
    await rejects(write("boris", { body: "api_key = abcdefghijklmnop\n\nКак проверить: никак." }), "invalid_input", /secret/);
    await rejects(write("boris", { fields: { access: ["nobody"] } }), "invalid_input", /unknown label/);
    await rejects(write("gleb", { fields: { title: "X" } }), "not_found");
  });

  it("creates a note with a gateway id and default dates", async () => {
    gateway = await startGateway();
    const args: Partial<WriteArgs> = { action: "create", path: "sales/playbook/follow-up.md", fields: { title: "Письмо после звонка", access: ["sales"], owner: "boris", kind: "process" }, body: "Отправьте итоги в день звонка." };
    const preview = (await write("boris", args)) as Record<string, unknown>;
    await write("boris", { ...args, confirm: code(preview) });
    const text = readFileSync(join(gateway.brainDir, "sales/playbook/follow-up.md"), "utf8");
    expect(text).toMatch(/^---\nid: n-[0-9a-f]{12}\n/);
    expect(text).toMatch(/review_by: \d{4}-\d{2}-\d{2}/);
    await rejects(write("boris", args), "conflict", /already exists/);
  });
});

describe("brain_write for service roles", () => {
  it("writes at once with write_mode direct", async () => {
    gateway = await startGateway();
    const result = (await write("import-bot", { action: "create", path: "product/catalog/plans.md", fields: { title: "Тарифы", access: ["team"], owner: "anna" }, body: "Три тарифа.\n\nКак проверить: страница тарифов." })) as Record<string, unknown>;
    expect(result.status).toBe("applied");
    expect(gitLog(gateway.brainDir, "%B").join("\n")).toContain("Confirmed-by: direct (service role)");
  });

  it("needs a signature of trusted code with write_mode approval", async () => {
    gateway = await startGateway();
    const args: Partial<WriteArgs> = { path: "support/public/reset-password.md", body: "Нажмите «Забыли пароль».\n\nКак проверить: пройдите сброс на тестовом аккаунте." };
    const pending = (await write("help-writer", args)) as Record<string, string>;
    expect(pending.status).toBe("needs_approval");
    await rejects(write("help-writer", { ...args, confirm: "anything" }), "forbidden");
    const wrongKey = signApproval(randomBytes(32).toString("hex"), { role: "help-writer", path: args.path!, base: pending.base!, change: pending.change!, exp: Date.now() + 60_000 });
    await rejects(write("help-writer", { ...args, approval: wrongKey }), "forbidden", /approval is invalid/);
    const otherChange = signApproval(gateway.config.approvalSecret!, { role: "help-writer", path: args.path!, base: pending.base!, change: "0".repeat(64), exp: Date.now() + 60_000 });
    await rejects(write("help-writer", { ...args, approval: otherChange }), "forbidden");
    const approval = signApproval(gateway.config.approvalSecret!, { role: "help-writer", path: args.path!, base: pending.base!, change: pending.change!, exp: Date.now() + 60_000 });
    expect(((await write("help-writer", { ...args, approval })) as Record<string, unknown>).status).toBe("applied");
  });

  it("keeps a service role inside its write folders", async () => {
    gateway = await startGateway();
    await rejects(write("help-writer", { path: "support/internal/x.md", action: "create", fields: { title: "X", access: ["support"], owner: "vera" }, body: "Текст.\n\nКак проверить: никак." }), "forbidden", /outside/);
  });
});

describe("brain_write with edits: one preview, one code, one commit", () => {
  const SECOND = "product/features/export.md";
  const body = "Один клиент держит до 8 активных бронирований.\n\nКак проверить: откройте настройки тарифа.";
  const fresh = { action: "create" as const, path: SECOND, fields: { title: "Экспорт", access: ["team"], owner: "anna" }, body: "Экспорт работает в CSV.\n\nКак проверить: нажмите «Экспорт»." };
  const batch = (extra: Partial<WriteArgs> = {}): Partial<WriteArgs> => ({ path: undefined, edits: [{ path: PATH, body }, fresh], comment: "лимит и экспорт", ...extra });

  it("returns one summary and one code for all edits and writes them in one commit", async () => {
    gateway = await startGateway();
    const commits = gitLog(gateway.brainDir).length;
    const preview = (await write("boris", batch())) as Record<string, unknown>;
    expect(preview.status).toBe("preview");
    expect(String(preview.summary)).toContain("Правок: 2");
    expect(String(preview.summary)).toContain(PATH);
    expect(String(preview.summary)).toContain(SECOND);
    expect(preview.edits).toEqual([{ action: "update", path: PATH }, { action: "create", path: SECOND }]);
    expect(String(preview.next)).toContain("Применить все 2?");
    expect(gitLog(gateway.brainDir)).toHaveLength(commits);

    const applied = (await write("boris", batch({ confirm: code(preview) }))) as Record<string, unknown>;
    expect(applied.status).toBe("applied");
    expect(gitLog(gateway.brainDir)).toHaveLength(commits + 1);
    expect(readFileSync(join(gateway.brainDir, PATH), "utf8")).toContain("до 8 активных");
    expect(readFileSync(join(gateway.brainDir, SECOND), "utf8")).toContain("Экспорт работает");
    const message = gitLog(gateway.brainDir, "%B").join("\n");
    expect(message).toContain("brain: 2 edits");
    expect(message).toMatch(/Confirmed-by: person, confirm code after preview \(2 edits/);
    await rejects(write("boris", batch({ confirm: code(preview) })), "invalid_input", /nothing changes/);
  });

  it("refuses the code for another set of edits and writes nothing", async () => {
    gateway = await startGateway();
    const preview = await write("boris", batch());
    const commits = gitLog(gateway.brainDir).length;
    await rejects(write("boris", { ...batch({ confirm: code(preview) }), edits: [{ path: PATH, body }] }), "forbidden", /another change/);
    await rejects(write("boris", { ...batch({ confirm: code(preview) }), edits: [{ path: PATH, body: body + " Ещё." }, fresh] }), "forbidden", /another change/);
    expect(gitLog(gateway.brainDir)).toHaveLength(commits);
  });

  it("writes nothing when one of the notes changed after the preview", async () => {
    gateway = await startGateway();
    const preview = await write("boris", batch());
    writeFileSync(join(gateway.brainDir, PATH), readFileSync(join(gateway.brainDir, PATH), "utf8") + "\nПравка руками.\n");
    await rejects(write("boris", batch({ confirm: code(preview) })), "conflict");
    expect(() => readFileSync(join(gateway.brainDir, SECOND), "utf8")).toThrow();
  });

  it("checks every edit before it gives a code", async () => {
    gateway = await startGateway();
    await rejects(write("boris", batch({ edits: [{ path: PATH, body }, { ...fresh, path: "finance/budget/x.md" }] })), "forbidden", /outside your write folders/);
    await rejects(write("boris", batch({ edits: [{ path: PATH, body }, { path: PATH, body: body + " Ещё." }] })), "invalid_input", /passed twice/);
    await rejects(write("boris", batch({ edits: [] })), "invalid_input", /from 1 to 20/);
    await rejects(write("boris", { ...batch(), path: PATH }), "invalid_input", /either the fields of one edit/);
    const tooMany = Array.from({ length: 21 }, (_, i) => ({ ...fresh, path: `product/features/n${i}.md` }));
    await rejects(write("boris", batch({ edits: tooMany })), "invalid_input", /from 1 to 20/);
  });

  it("dry_run checks all edits and returns their texts without a code", async () => {
    gateway = await startGateway();
    const result = (await write("boris", batch({ dry_run: true }))) as { status: string; edits: Array<{ path: string; text: string }> };
    expect(result.status).toBe("checked");
    expect(result.edits.map((e) => e.path)).toEqual([PATH, SECOND]);
    expect(result.edits[1]!.text).toContain("Экспорт работает");
  });

  it("is not for service roles: they write one note per call", async () => {
    gateway = await startGateway();
    await rejects(write("import-bot", batch({ edits: [{ ...fresh, path: "product/catalog/a.md" }] })), "invalid_input", /one note per call/);
  });
});
