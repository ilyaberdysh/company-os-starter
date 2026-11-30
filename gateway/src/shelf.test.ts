import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAgentHistory } from "./agent-history.js";
import { loadConfig } from "./config.js";
import { logCall } from "./db.js";
import { startGateway } from "./test-util.js";

let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
beforeEach(() => clearAgentHistory());
afterEach(() => gateway?.close());

const idToken = (claims: Record<string, unknown>) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;

async function start(options: { github?: "ok" | "down" | "off" } = {}) {
  const state = { email: "boris@example.com", nonce: "", githubCalls: 0 };
  const fakeFetch = (async (input: string | URL | Request) => {
    if (String(input).startsWith("https://api.github.com/")) {
      state.githubCalls += 1;
      if (options.github === "down") return new Response("{}", { status: 500 });
      expect(String(input)).toContain("/repos/example-org/agents/commits?path=");
      return new Response(JSON.stringify([{ sha: "abc1234", html_url: "https://github.com/example-org/agents/commit/abc1234", commit: { message: "Уточнить промпт агента справки\n\nподробности", author: { name: "Вера", date: "2026-11-20T10:00:00Z" } } }]), { status: 200 });
    }
    return new Response(JSON.stringify({ id_token: idToken({ iss: "https://accounts.google.com", aud: "client-id", exp: Date.now() / 1000 + 300, nonce: state.nonce, email: state.email, email_verified: true, hd: "example.com" }) }), { status: 200 });
  }) as typeof fetch;
  gateway = await startGateway(
    { sso: { ...loadConfig({}).sso, clientId: "client-id", clientSecret: "client-secret", allowedDomain: "example.com" }, ...(options.github === "off" ? {} : { agentHistoryRepo: "example-org/agents", agentHistoryToken: "read-only-token" }) },
    fakeFetch,
  );
  return state;
}

/** Вход через SSO: возвращает cookie сессии или ответ с отказом. */
async function signIn(state: { email: string; nonce: string }, email: string) {
  const g = gateway!;
  state.email = email;
  const login = await fetch(new URL("/login", g.base), { redirect: "manual" });
  expect(login.status).toBe(303);
  const sso = new URL(login.headers.get("location")!);
  state.nonce = sso.searchParams.get("nonce")!;
  const binder = login.headers.get("set-cookie")!.split(";")[0]!;
  const callback = await fetch(new URL(`/auth/sso/callback?state=${sso.searchParams.get("state")}&code=sso-code`, g.base), { redirect: "manual", headers: { cookie: binder } });
  return { callback, binder, cookie: callback.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith("cos_session=")) };
}

const get = (path: string, cookie?: string) => fetch(new URL(path, gateway!.base), { redirect: "manual", headers: cookie ? { cookie } : {} });

describe("agent shelf", () => {
  it("sends a visitor without a session to the sign-in page and says so when SSO is off", async () => {
    const state = await start();
    expect(state.githubCalls).toBe(0);
    const res = await get("/agents");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login");
    gateway!.close();
    gateway = await startGateway();
    expect((await get("/agents")).status).toBe(404);
    expect((await get("/login")).status).toBe(404);
  });

  it("lets people from people.yaml in and refuses strangers and inactive people, and hands a foreign state to the OAuth flow", async () => {
    const state = await start();
    for (const email of ["stranger@example.com", "gleb@example.com"]) {
      const refused = await signIn(state, email);
      expect(refused.callback.status).toBe(403);
      expect(refused.cookie).toBeUndefined();
    }
    const ok = await signIn(state, "boris@example.com");
    expect(ok.callback.status).toBe(303);
    expect(ok.callback.headers.get("location")).toBe("/agents");
    expect(ok.cookie).toBeDefined();
    const again = await fetch(new URL("/auth/sso/callback?state=whatever&code=x", gateway!.base), { redirect: "manual", headers: { cookie: ok.binder } });
    expect(again.status).toBe(400);
  });

  it("shows the access, tools and activity of an agent to every person, and git changes from the repository", async () => {
    const state = await start();
    logCall(gateway!.db, { started: Date.now(), personId: "help-writer", kind: "service", tokenId: 1, tool: "brain_search", params: { query: "СЕКРЕТНЫЙ-ПАРАМЕТР" } });
    logCall(gateway!.db, { started: Date.now(), personId: "help-writer", kind: "service", tokenId: 1, tool: "brain_write", params: {}, error: { code: "forbidden", message: "СЕКРЕТНЫЙ-ТЕКСТ-ОШИБКИ" } });
    const { cookie } = await signIn(state, "boris@example.com");
    const list = await (await get("/agents", cookie)).text();
    expect(list).toContain("Агент справки");
    expect(list).toContain("Бот поддержки");
    expect(list).not.toContain("Анна Смирнова");
    const res = await get("/agents/help-writer", cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const body = await res.text();
    expect(body).toContain("Готовит правки публичной справки.");
    expect(body).toContain("Вера Орлова");
    expect(body).toContain("<code>support/public</code>");
    expect(body).toContain("только с подписью доверенного кода");
    expect(body).toContain("<code>brain_write</code>");
    expect(body).toMatch(/Вызовов<\/dt><dd>2 <span class="bad">ошибок: 1/);
    expect(body).toContain("Уточнить промпт агента справки");
    expect(body).toContain("https://github.com/example-org/agents/commit/abc1234");
    expect(body).not.toContain("Последние вызовы");
    expect(body).not.toContain("read-only-token");
    expect((await get("/agents/nobody", cookie)).status).toBe(404);
    expect((await get("/agents/anna", cookie)).status).toBe(404);
  });

  it("shows the last calls only to the admin group, without parameters and error texts", async () => {
    const state = await start();
    logCall(gateway!.db, { started: Date.now(), personId: "help-writer", kind: "service", tokenId: 1, tool: "brain_search", params: { query: "СЕКРЕТНЫЙ-ПАРАМЕТР" } });
    logCall(gateway!.db, { started: Date.now(), personId: "help-writer", kind: "service", tokenId: 1, tool: "brain_write", params: {}, error: { code: "forbidden", message: "СЕКРЕТНЫЙ-ТЕКСТ-ОШИБКИ" } });
    const { cookie } = await signIn(state, "anna@example.com");
    const body = await (await get("/agents/help-writer", cookie)).text();
    expect(body).toContain("Последние вызовы");
    expect(body).toContain("ошибка · forbidden");
    expect(body).not.toContain("СЕКРЕТНЫЙ");
  });

  it("says the history is not connected without a repository and hides the block when GitHub fails", async () => {
    const state = await start({ github: "off" });
    let session = await signIn(state, "boris@example.com");
    expect(await (await get("/agents/help-writer", session.cookie)).text()).toContain("История не подключена");
    gateway!.close();
    const down = await start({ github: "down" });
    session = await signIn(down, "boris@example.com");
    const body = await (await get("/agents/help-writer", session.cookie)).text();
    expect(body).not.toContain("Последние изменения");
    expect(body).toContain("Работа за 7 дней");
    await get("/agents/help-writer", session.cookie);
    expect(down.githubCalls).toBeLessThanOrEqual(2);
  });

  it("closes the session on logout", async () => {
    const state = await start();
    const { cookie } = await signIn(state, "boris@example.com");
    expect((await get("/agents", cookie)).status).toBe(200);
    const out = await fetch(new URL("/logout", gateway!.base), { method: "POST", redirect: "manual", headers: { cookie: cookie! } });
    expect(out.status).toBe(303);
    expect((await get("/agents", cookie)).status).toBe(303);
  });
});
