import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { issueToken, revokePerson, revokeToken } from "./tokens.js";
import { json, startGateway, text } from "./test-util.js";

let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
afterEach(() => gateway?.close());

const post = (url: URL, token?: string, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

describe("access to the gateway", () => {
  it("refuses a request without a token, with a wrong token, a revoked token and for an inactive person", async () => {
    gateway = await startGateway();
    expect((await post(gateway.url)).status).toBe(401);
    expect((await post(gateway.url, "cos_wrong")).status).toBe(401);
    const { token, id } = issueToken(gateway.db, "boris", 30);
    expect((await post(gateway.url, token)).status).toBe(200);
    revokeToken(gateway.db, id);
    expect((await post(gateway.url, token)).status).toBe(401);
    const second = issueToken(gateway.db, "boris", 30);
    revokePerson(gateway.db, "boris");
    expect((await post(gateway.url, second.token)).status).toBe(401);
    expect((await post(gateway.url, issueToken(gateway.db, "gleb", 30).token)).status).toBe(401);
    expect((await post(gateway.url, issueToken(gateway.db, "nobody", 30).token)).status).toBe(401);
  });

  it("announces OAuth in WWW-Authenticate only when SSO is configured", async () => {
    gateway = await startGateway();
    expect((await post(gateway.url)).headers.get("www-authenticate")).toBeNull();
    gateway.close();
    gateway = await startGateway({ sso: { ...gateway.config.sso, clientId: "id", clientSecret: "secret" } });
    expect((await post(gateway.url)).headers.get("www-authenticate")).toMatch(/resource_metadata=".*\/\.well-known\/oauth-protected-resource\/mcp"/);
  });

  it("shows a person six tools and each role only its own operations through run", async () => {
    gateway = await startGateway();
    const names = async (id: string) => {
      const client = await gateway!.connect(issueToken(gateway!.db, id, 1).token);
      const list = (await client.listTools()).tools.map((t) => t.name).sort();
      await client.close();
      return list;
    };
    const six = ["brain_read", "brain_search", "brain_write", "open", "run", "whoami"];
    for (const id of ["vera", "boris", "anna"]) expect(await names(id)).toEqual(six);
    expect(await names("support-bot")).toEqual(["brain_read", "brain_search", "crm_deal", "whoami"]);
    expect(await names("help-writer")).toEqual(["brain_read", "brain_search", "brain_write", "whoami"]);
    const operations = async (id: string) => {
      const client = await gateway!.connect(issueToken(gateway!.db, id, 1).token);
      const run = (await client.listTools()).tools.find((t) => t.name === "run")!;
      await client.close();
      return [...(run.description ?? "").matchAll(/^- (\w+):/gm)].map((m) => m[1]);
    };
    expect(await operations("vera")).toEqual(["crm_deal"]);
    expect(await operations("anna")).toEqual(["calls_recent"]);
  });

  it("calls an operation through run, explains it with help and refuses an operation outside the role", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ id: "D-1", title: "Сделка", stage: "demo", contact_phone: "+7 900 000-00-00" }), { status: 200 })) as typeof fetch;
    gateway = await startGateway({ crmBaseUrl: "https://crm.example.com/api", crmApiKey: "crm-key-for-tests" }, fakeFetch);
    const vera = await gateway.connect(issueToken(gateway.db, "vera", 1).token);
    expect(json(await vera.callTool({ name: "run", arguments: { tool: "crm_deal", args: { deal_id: "D-1" } } }))).toEqual({ id: "D-1", title: "Сделка", stage: "demo" });
    expect(json(await vera.callTool({ name: "run", arguments: { tool: "crm_deal", args: '{"deal_id":"D-1"}' } })).id).toBe("D-1");
    const help = text(await vera.callTool({ name: "run", arguments: { tool: "help", args: { name: "crm_deal" } } }));
    expect(help).toContain("deal_id");
    expect(text(await vera.callTool({ name: "run", arguments: { tool: "help" } }))).toContain("tools/crm_deal");
    const refused = await vera.callTool({ name: "run", arguments: { tool: "calls_recent", args: {} } });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/not found or no access/);
    const rows = gateway.db.prepare("SELECT tool, status FROM calls WHERE person_id = 'vera' ORDER BY id").all() as Array<Record<string, string>>;
    expect(rows.map((r) => [r.tool, r.status])).toEqual([["crm_deal", "ok"], ["crm_deal", "ok"], ["help", "ok"], ["help", "ok"], ["run", "error"]]);
    await vera.close();
  });

  it("refuses a REST call to a tool outside the role with 403", async () => {
    gateway = await startGateway();
    const call = (token: string, tool: string, body: unknown) =>
      fetch(new URL(`/v1/tools/${tool}`, gateway!.base), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const bot = issueToken(gateway.db, "support-bot", 1).token;
    expect((await call(bot, "calls_recent", {})).status).toBe(403);
    expect((await call(bot, "open", {})).status).toBe(403);
    const found = await call(bot, "brain_search", { query: "пароль" });
    expect(found.status).toBe(200);
    expect(((await found.json()) as Array<{ path: string }>).map((r) => r.path)).toEqual(["support/public/reset-password.md"]);
    expect((await call(bot, "brain_read", { path: "../people.yaml" })).status).toBe(400);
  });
});

describe("reading by labels", () => {
  it("returns only notes whose label the caller has", async () => {
    gateway = await startGateway();
    const bot = await gateway.connect(issueToken(gateway.db, "support-bot", 1).token);
    const read = (client: typeof bot, path: string) => client.callTool({ name: "brain_read", arguments: { path } });
    expect((await read(bot, "support/public/reset-password.md")).isError).toBeFalsy();
    const hidden = await read(bot, "product/features/booking-limits.md");
    expect(hidden.isError).toBe(true);
    expect(text(hidden)).toMatch(/not found or no access/);
    const boris = await gateway.connect(issueToken(gateway.db, "boris", 1).token);
    expect((await read(boris, "sales/playbook/discovery-call.md")).isError).toBeFalsy();
    expect((await read(boris, "finance/budget/budget-process.md")).isError).toBe(true);
    const search = json(await boris.callTool({ name: "brain_search", arguments: { query: "бюджет квартал" } }));
    expect(search).toEqual([]);
    await bot.close();
    await boris.close();
  });
});

describe("skills and instructions", () => {
  it("sends the skill rule, the write rule and the skill catalog of the role in instructions", async () => {
    gateway = await startGateway();
    const client = await gateway.connect(issueToken(gateway.db, "vera", 1).token);
    const instructions = client.getInstructions() ?? "";
    expect(instructions.indexOf("каталогом скиллов")).toBeLessThan(instructions.indexOf("common/brain-note"));
    expect(instructions.indexOf("confirm")).toBeLessThan(instructions.indexOf("common/brain-note"));
    expect(instructions).toContain("common/brain-note");
    expect(instructions).toContain("support/triage");
    expect(instructions).not.toContain("sales/call-prep");
    await client.close();
  });

  it("keeps instructions within 2000 characters however many skills there are", async () => {
    gateway = await startGateway();
    const many = Array.from({ length: 60 }, (_, i) => `skills/common/skill-number-${i}/SKILL.md`);
    for (const path of many) {
      mkdirSync(dirname(join(gateway.config.skillsDir!, path)), { recursive: true });
      writeFileSync(join(gateway.config.skillsDir!, path), `---\nname: x\ndescription: Используй, когда нужно сделать задачу номер ${path.length}, подробно и по шагам, с проверкой результата в конце работы.\nowner: anna\n---\n`);
    }
    execFileSync("git", ["-C", gateway.config.skillsDir!, "add", "."]);
    execFileSync("git", ["-C", gateway.config.skillsDir!, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "many"]);
    const client = await gateway.connect(issueToken(gateway.db, "vera", 1).token);
    const instructions = client.getInstructions() ?? "";
    expect(instructions.length).toBeLessThanOrEqual(2000);
    expect(instructions).toMatch(/…ещё \d+: open\("skills\/"\)/);
    const open = (await client.listTools()).tools.find((t) => t.name === "open")!;
    expect(open.description!.length).toBeLessThanOrEqual(2048);
    expect(open.description).toContain("common/skill-number-0");
    await client.close();
  });

  it("names the skills of the person in the description of open and opens only the visible ones", async () => {
    gateway = await startGateway();
    const client = await gateway.connect(issueToken(gateway.db, "vera", 1).token);
    const open = (await client.listTools()).tools.find((t) => t.name === "open")!;
    expect(open.description).toMatch(/^Первый шаг любой рабочей задачи/);
    expect(open.description).toContain("support/triage");
    expect(open.description).not.toContain("sales/call-prep");
    const callOpen = async (path: string) => client.callTool({ name: "open", arguments: { path } });
    expect(text(await callOpen(""))).toContain("skills/ — скиллы по вашей роли: 2");
    expect(text(await callOpen("skills/"))).toContain("support/triage");
    expect(text(await callOpen("skills/support/triage"))).toContain("Разбор обращения");
    expect(text(await callOpen("AGENTS.md"))).toContain("Работай только через инструменты шлюза");
    for (const path of ["skills/sales/call-prep", "skills/sales", "skills/support/triage/nothing.md", "skills/../people.yaml"]) {
      const refused = await callOpen(path);
      expect(refused.isError, path).toBe(true);
    }
    const boris = await gateway.connect(issueToken(gateway.db, "boris", 1).token);
    expect(text(await boris.callTool({ name: "open", arguments: { path: "skills/sales/call-prep/references/questions.md" } }))).toContain("Вопросы для звонка");
    await client.close();
    await boris.close();
  });

  it("gives no instructions to service roles", async () => {
    gateway = await startGateway();
    const client = await gateway.connect(issueToken(gateway.db, "support-bot", 1).token);
    expect(client.getInstructions()).toBeUndefined();
    await client.close();
  });
});

describe("audit log", () => {
  it("writes every call, errors included, without tokens, texts and confirm codes", async () => {
    gateway = await startGateway();
    const { token } = issueToken(gateway.db, "boris", 1);
    const client = await gateway.connect(token);
    await client.callTool({ name: "whoami", arguments: {} });
    const args = { path: "sales/playbook/discovery-call.md", body: "1. Спросите о задаче клиента. Секретный текст.", comment: "правка" };
    const preview = json(await client.callTool({ name: "brain_write", arguments: args }));
    await client.callTool({ name: "brain_write", arguments: { ...args, confirm: preview.confirm_code } });
    await client.callTool({ name: "brain_read", arguments: { path: "finance/budget/budget-process.md" } });
    const rows = gateway.db.prepare("SELECT person_id, tool, params, status, error_code FROM calls ORDER BY id").all() as Array<Record<string, string>>;
    expect(rows.map((r) => [r.person_id, r.tool, r.status])).toEqual([
      ["boris", "whoami", "ok"],
      ["boris", "brain_write", "ok"],
      ["boris", "brain_write", "ok"],
      ["boris", "brain_read", "error"],
    ]);
    expect(rows[3]!.error_code).toBe("not_found");
    const all = JSON.stringify(rows);
    expect(all).not.toContain(token);
    expect(all).not.toContain("Секретный текст");
    expect(all).not.toContain(String(preview.confirm_code));
    const admin = await gateway.connect(issueToken(gateway.db, "anna", 1).token);
    const recent = JSON.parse(text(await admin.callTool({ name: "run", arguments: { tool: "calls_recent", args: { person: "boris", limit: 2 } } }))) as Array<{ tool: string }>;
    expect(recent.map((r) => r.tool)).toEqual(["brain_read", "brain_write"]);
    await client.close();
    await admin.close();
  });
});

describe("audit log params", () => {
  it("keeps only schema fields: texts in unknown fields, wrong types and nested extras stay out of the log", async () => {
    gateway = await startGateway();
    const { token } = issueToken(gateway.db, "boris", 1);
    const rest = (tool: string, body: unknown) =>
      fetch(new URL(`/v1/tools/${tool}`, gateway!.base), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const calls = () => gateway!.db.prepare("SELECT tool, params, status FROM calls ORDER BY id").all() as Array<{ tool: string; params: string; status: string }>;

    await rest("brain_write", { path: "sales/playbook/x.md", content: "ТЕКСТ-В-ЧУЖОМ-ПОЛЕ", title: "ТЕКСТ-В-НАЗВАНИИ", comment: "правка" });
    await rest("brain_write", { comment: "правка", dry_run: true, edits: [{ path: "sales/playbook/x.md", body: "ТЕКСТ-В-ТЕЛЕ", text: "ТЕКСТ-В-ЛИШНЕМ-ПОЛЕ" }] });
    await rest("brain_write", { path: "sales/playbook/x.md", body: { text: "ТЕКСТ-В-ОБЪЕКТЕ" }, edits: "ТЕКСТ-В-СТРОКЕ", comment: "правка" });
    await rest("brain_search", { query: "звонок", prototype: "ТЕКСТ-В-ЧУЖОМ-ПОЛЕ" });
    await rest("brain_read", { path: "sales/playbook/discovery-call.md", constructor: "ТЕКСТ-В-ЧУЖОМ-ПОЛЕ" });

    const rows = calls();
    const logged = JSON.stringify(rows);
    for (const secret of ["ТЕКСТ-В-ЧУЖОМ-ПОЛЕ", "ТЕКСТ-В-НАЗВАНИИ", "ТЕКСТ-В-ТЕЛЕ", "ТЕКСТ-В-ЛИШНЕМ-ПОЛЕ", "ТЕКСТ-В-ОБЪЕКТЕ", "ТЕКСТ-В-СТРОКЕ"]) expect(logged, secret).not.toContain(secret);
    expect(rows.map((r) => r.tool)).toEqual(["brain_write", "brain_write", "brain_write", "brain_search", "brain_read"]);
    expect(JSON.parse(rows[0]!.params)).toEqual({ path: "sales/playbook/x.md", comment: "правка", ignored_fields: ["content", "title"] });
    expect(JSON.parse(rows[1]!.params).edits).toEqual([{ path: "sales/playbook/x.md", body: "<12 chars>" }]);
    expect(JSON.parse(rows[2]!.params)).toMatchObject({ body: "<object>", edits: "<14 chars>" });
    expect(JSON.parse(rows[3]!.params)).toEqual({ query: "звонок", ignored_fields: ["prototype"] });
    expect(JSON.parse(rows[4]!.params)).toEqual({ path: "sales/playbook/discovery-call.md", ignored_fields: ["constructor"] });
  });
});

describe("adapter example: crm_deal", () => {
  it("adds the key only on the gateway side and returns only safe fields", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ id: "D-42", title: "Сеть кофеен", stage: "demo", amount: 120000, currency: "RUB", contact_phone: "+7 900 000-00-00", owner: "boris" }), { status: 200 });
    }) as typeof fetch;
    gateway = await startGateway({ crmBaseUrl: "https://crm.example.com/api", crmApiKey: "crm-key-for-tests" }, fakeFetch);
    const client = await gateway.connect(issueToken(gateway.db, "boris", 1).token);
    const deal = json(await client.callTool({ name: "run", arguments: { tool: "crm_deal", args: { deal_id: "D-42" } } }));
    expect(deal).toEqual({ id: "D-42", title: "Сеть кофеен", stage: "demo", amount: 120000, currency: "RUB", owner: "boris" });
    expect(seen).toEqual([{ url: "https://crm.example.com/api/deals/D-42", auth: "Bearer crm-key-for-tests" }]);
    expect(JSON.stringify(gateway.db.prepare("SELECT * FROM calls").all())).not.toContain("crm-key-for-tests");
    await client.close();
  });

  it("answers not_configured without a key", async () => {
    gateway = await startGateway();
    const client = await gateway.connect(issueToken(gateway.db, "boris", 1).token);
    const result = await client.callTool({ name: "run", arguments: { tool: "crm_deal", args: { deal_id: "D-42" } } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/CRM is not connected/);
    await client.close();
  });
});
