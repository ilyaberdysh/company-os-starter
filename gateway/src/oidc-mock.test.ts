import { createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { startGateway } from "./test-util.js";
// @ts-expect-error JavaScript без типов: dev-инструмент вне образа шлюза
import { startMock } from "../dev/oidc-mock.mjs";

let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
let mock: Server | undefined;
afterEach(() => {
  gateway?.close();
  mock?.close();
});

async function signIn(email: string) {
  const started = await startMock({ port: 0, clientId: "client-id", clientSecret: "client-secret", email });
  mock = started.server;
  const sso = { ...loadConfig({}).sso, issuer: started.issuer, authUrl: `${started.issuer}/auth`, tokenUrl: `${started.issuer}/token`, google: false, clientId: "client-id", clientSecret: "client-secret", allowedDomain: "example.com" };
  gateway = await startGateway({ sso });
  const g = gateway;
  const redirect = "http://127.0.0.1:43210/callback";
  const reg = await fetch(new URL("/oauth/register", g.base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Test CLI", redirect_uris: [redirect], token_endpoint_auth_method: "none" }) });
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = await fetch(new URL(`/oauth/authorize?${new URLSearchParams({ client_id, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1" })}`, g.base), { redirect: "manual" });
  const cookie = authorize.headers.get("set-cookie")!.split(";")[0]!;
  const toMock = await fetch(authorize.headers.get("location")!, { redirect: "manual" });
  expect(toMock.status).toBe(302);
  const back = new URL(toMock.headers.get("location")!);
  const callback = await fetch(new URL(`/auth/sso/callback${back.search}`, g.base), { headers: { cookie } });
  return { g, callback, cookie, client_id, verifier, redirect };
}

describe("dev OIDC mock", () => {
  it("lets a person from people.yaml sign in through the gateway SSO flow", async () => {
    const { g, callback, cookie, client_id, verifier, redirect } = await signIn("boris@example.com");
    expect(callback.status).toBe(200);
    const request = /name="request" value="([^"]+)"/.exec(await callback.text())![1]!;
    const consent = await fetch(new URL("/oauth/consent", g.base), {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: new URL(g.config.publicUrl).origin },
      body: new URLSearchParams({ request, decision: "allow" }),
    });
    const code = new URL(consent.headers.get("location")!).searchParams.get("code")!;
    const token = await fetch(new URL("/oauth/token", g.base), { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, redirect_uri: redirect, code_verifier: verifier }) });
    expect(token.status).toBe(200);
    const { access_token } = (await token.json()) as { access_token: string };
    const client = await g.connect(access_token);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("whoami");
    await client.close();
  });

  it("is refused by the gateway for an e-mail that is not in people.yaml", async () => {
    const { callback } = await signIn("stranger@example.com");
    expect(callback.status).toBe(403);
    expect(await callback.text()).toContain("people.yaml");
  });
});
