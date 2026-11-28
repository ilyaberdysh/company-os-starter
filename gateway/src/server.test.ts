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

  it("shows each role only its tools", async () => {
    gateway = await startGateway();
    const names = async (id: string) => {
      const client = await gateway!.connect(issueToken(gateway!.db, id, 1).token);
      const list = (await client.listTools()).tools.map((t) => t.name).sort();
      await client.close();
      return list;
    };
    const base = ["brain_read", "brain_search", "brain_write", "skill_list", "skill_read", "whoami"];
    expect(await names("vera")).toEqual([...base, "crm_deal"].sort());
    expect(await names("boris")).toEqual([...base, "crm_deal"].sort());
    expect(await names("anna")).toEqual([...base, "calls_recent"].sort());
    expect(await names("support-bot")).toEqual(["brain_read", "brain_search", "crm_deal", "whoami"]);
    expect(await names("help-writer")).toEqual(["brain_read", "brain_search", "brain_write", "whoami"]);
  });

  it("refuses a REST call to a tool outside the role with 403", async () => {
    gateway = await startGateway();
    const call = (token: string, tool: string, body: unknown) =>
      fetch(new URL(`/v1/tools/${tool}`, gateway!.base), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const bot = issueToken(gateway.db, "support-bot", 1).token;
    expect((await call(bot, "calls_recent", {})).status).toBe(403);
    expect((await call(bot, "skill_list", {})).status).toBe(403);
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
  it("sends AGENTS.md and the skill catalog of the role in instructions", async () => {
    gateway = await startGateway();
    const client = await gateway.connect(issueToken(gateway.db, "vera", 1).token);
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("Работай только через инструменты шлюза");
    expect(instructions).toContain("common/brain-note");
    expect(instructions).toContain("support/triage");
    expect(instructions).not.toContain("sales/call-prep");
    const own = json(await client.callTool({ name: "skill_read", arguments: { skill: "support/triage" } }));
    expect(String(own.content)).toContain("Разбор обращения");
    const other = await client.callTool({ name: "skill_read", arguments: { skill: "sales/call-prep" } });
    expect(other.isError).toBe(true);
    await client.close();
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
    const recent = JSON.parse(text(await admin.callTool({ name: "calls_recent", arguments: { person: "boris", limit: 2 } }))) as Array<{ tool: string }>;
    expect(recent.map((r) => r.tool)).toEqual(["brain_read", "brain_write"]);
    await client.close();
    await admin.close();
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
    const deal = json(await client.callTool({ name: "crm_deal", arguments: { deal_id: "D-42" } }));
    expect(deal).toEqual({ id: "D-42", title: "Сеть кофеен", stage: "demo", amount: 120000, currency: "RUB", owner: "boris" });
    expect(seen).toEqual([{ url: "https://crm.example.com/api/deals/D-42", auth: "Bearer crm-key-for-tests" }]);
    expect(JSON.stringify(gateway.db.prepare("SELECT * FROM calls").all())).not.toContain("crm-key-for-tests");
    await client.close();
  });

  it("answers not_configured without a key", async () => {
    gateway = await startGateway();
    const client = await gateway.connect(issueToken(gateway.db, "boris", 1).token);
    const result = await client.callTool({ name: "crm_deal", arguments: { deal_id: "D-42" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/CRM is not connected/);
    await client.close();
  });
});
