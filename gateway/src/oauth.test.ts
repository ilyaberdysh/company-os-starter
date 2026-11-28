import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { startGateway } from "./test-util.js";

let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
afterEach(() => gateway?.close());

const idToken = (claims: Record<string, unknown>) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;

async function start(email: string) {
  let nonce = "";
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    void init;
    return new Response(JSON.stringify({ id_token: idToken({ iss: "https://accounts.google.com", aud: "client-id", exp: Date.now() / 1000 + 300, nonce, email, email_verified: true, hd: "example.com" }) }), { status: 200 });
  }) as typeof fetch;
  gateway = await startGateway({ sso: { ...(await import("./config.js")).loadConfig({}).sso, clientId: "client-id", clientSecret: "client-secret", allowedDomain: "example.com" } }, fakeFetch);
  return { setNonce: (value: string) => (nonce = value) };
}

async function signIn(redirect = "http://127.0.0.1:43210/callback") {
  const g = gateway!;
  const reg = await fetch(new URL("/oauth/register", g.base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Test CLI", redirect_uris: [redirect], token_endpoint_auth_method: "none" }) });
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = await fetch(new URL(`/oauth/authorize?${new URLSearchParams({ client_id, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1" })}`, g.base), { redirect: "manual" });
  expect(authorize.status).toBe(303);
  const sso = new URL(authorize.headers.get("location")!);
  expect(sso.origin).toBe("https://accounts.google.com");
  const cookie = authorize.headers.get("set-cookie")!.split(";")[0]!;
  return { client_id, verifier, sso, cookie, redirect };
}

describe("OAuth for MCP clients", () => {
  it("publishes the metadata", async () => {
    await start("boris@example.com");
    const meta = (await (await fetch(new URL("/.well-known/oauth-authorization-server", gateway!.base))).json()) as Record<string, unknown>;
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    const resource = (await (await fetch(new URL("/.well-known/oauth-protected-resource/mcp", gateway!.base))).json()) as Record<string, unknown>;
    expect(resource.resource).toBe(`${gateway!.config.publicUrl}/mcp`);
  });

  it("refuses a client with a redirect address outside the list", async () => {
    await start("boris@example.com");
    const reg = await fetch(new URL("/oauth/register", gateway!.base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example.net/cb"] }) });
    expect(reg.status).toBe(400);
  });

  it("signs a person in through SSO, asks for consent and issues tokens that work on /mcp", async () => {
    const { setNonce } = await start("boris@example.com");
    const g = gateway!;
    const flow = await signIn();
    setNonce(flow.sso.searchParams.get("nonce")!);
    const callback = await fetch(new URL(`/auth/sso/callback?state=${flow.sso.searchParams.get("state")}&code=sso-code`, g.base), { headers: { cookie: flow.cookie } });
    expect(callback.status).toBe(200);
    const consentPage = await callback.text();
    expect(consentPage).toContain("Test CLI");
    const request = /name="request" value="([^"]+)"/.exec(consentPage)![1]!;
    const consent = await fetch(new URL("/oauth/consent", g.base), {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: flow.cookie, origin: new URL(g.config.publicUrl).origin },
      body: new URLSearchParams({ request, decision: "allow" }),
    });
    expect(consent.status).toBe(303);
    const back = new URL(consent.headers.get("location")!);
    expect(back.searchParams.get("state")).toBe("s1");
    const form = { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: flow.client_id, redirect_uri: flow.redirect, code_verifier: flow.verifier };
    const tokenRes = await fetch(new URL("/oauth/token", g.base), { method: "POST", body: new URLSearchParams(form) });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
    const client = await g.connect(tokens.access_token);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("crm_deal");
    await client.close();

    expect((await fetch(new URL("/oauth/token", g.base), { method: "POST", body: new URLSearchParams(form) })).status).toBe(400);
    const listed = await fetch(g.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(listed.status).toBe(401);
  });

  it("refuses a person who is not in people.yaml", async () => {
    const { setNonce } = await start("stranger@example.com");
    const flow = await signIn();
    setNonce(flow.sso.searchParams.get("nonce")!);
    const callback = await fetch(new URL(`/auth/sso/callback?state=${flow.sso.searchParams.get("state")}&code=sso-code`, gateway!.base), { headers: { cookie: flow.cookie } });
    expect(callback.status).toBe(403);
    expect(await callback.text()).toContain("people.yaml");
  });

  it("refuses the consent form from another site", async () => {
    await start("boris@example.com");
    const res = await fetch(new URL("/oauth/consent", gateway!.base), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example.net" }, body: "request=x&decision=allow" });
    expect(res.status).toBe(403);
  });
});
