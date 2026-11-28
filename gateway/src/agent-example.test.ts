import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { issueToken } from "./tokens.js";
import { gitLog, startGateway } from "./test-util.js";
// @ts-expect-error JavaScript без типов: пример агента вне образа шлюза
import { runAgent } from "../../agents/example/agent.mjs";
// @ts-expect-error JavaScript без типов: пример агента вне образа шлюза
import { callTool } from "../../agents/example/gateway-client.mjs";
// @ts-expect-error JavaScript без типов: пример агента вне образа шлюза
import { review } from "../../agents/example/observer.mjs";
// @ts-expect-error JavaScript без типов: пример агента вне образа шлюза
import { createSigner, startSignerServer } from "../../agents/example/signer.mjs";

const PATH = "support/public/reset-password.md";

let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
let signerServer: Server | undefined;
afterEach(() => {
  gateway?.close();
  signerServer?.close();
});

async function setup() {
  gateway = await startGateway();
  const g = gateway;
  const token = issueToken(g.db, "help-writer", 1).token;
  const logged: Array<Record<string, unknown>> = [];
  const apply = createSigner({ gatewayUrl: g.base.href, token, secret: g.config.approvalSecret!, log: (entry: Record<string, unknown>) => logged.push(entry) });
  signerServer = await startSignerServer({ apply, signerToken: "signer-token", port: 0, host: "127.0.0.1" });
  const signerUrl = `http://127.0.0.1:${(signerServer!.address() as AddressInfo).port}`;
  const agent = (instruction: string, path = PATH) => runAgent({ gatewayUrl: g.base.href, token, signerUrl, signerToken: "signer-token", task: { path, instruction } });
  return { g, token, logged, signerUrl, agent, commits: () => gitLog(g.brainDir).length };
}

describe("example observer rules", () => {
  const before = { access: ["public"], content: "Один два три четыре пять шесть.\n\nКак проверить: откройте экран." };
  const text = (access: string, body: string) => `---\nid: n-x-note\naccess:\n  - ${access}\n---\n${body}\n`;
  it("refuses a change of access labels", async () => {
    expect(await review({ path: PATH, before, after: text("team", before.content), comment: "тест" })).toEqual({ ok: false, reason: "правка меняет метки access" });
  });
  it("refuses a change that removes most of the text", async () => {
    expect((await review({ path: PATH, before, after: text("public", "Один."), comment: "тест" })).ok).toBe(false);
  });
  it("accepts a small change and lets the model veto it", async () => {
    expect((await review({ path: PATH, before, after: text("public", `${before.content}\n\nЕщё одна строка.`), comment: "тест" })).ok).toBe(true);
    expect(await review({ path: PATH, before, after: text("public", before.content), comment: "тест", callModel: async () => "нет: нет источника" })).toEqual({ ok: false, reason: "нет: нет источника" });
  });
});

describe("example agent with observer and signer", () => {
  it("does not let the agent write without a signature", async () => {
    const { g, token, commits } = await setup();
    const before = commits();
    const args = { path: PATH, body: "Новый текст.\n\nКак проверить: пройдите сброс.\n", comment: "тест" };
    const preview = await callTool(g.base.href, token, "brain_write", args);
    expect(preview.data.status).toBe("needs_approval");
    expect(preview.data.written).toBe(false);
    const forged = await callTool(g.base.href, token, "brain_write", { ...args, approval: "v1.eyJhIjoxfQ.forged" });
    expect(forged.status).toBe(403);
    expect(commits()).toBe(before);
  });

  it("applies a change that the observer approves and the signer signs", async () => {
    const { g, token, agent, logged, commits } = await setup();
    const before = commits();
    const result = await agent("Ссылка действует 24 часа.");
    expect(result, JSON.stringify(result)).toMatchObject({ status: "applied" });
    expect(commits()).toBe(before + 1);
    expect(gitLog(g.brainDir, "%B").join("\n")).toContain("Confirmed-by: signed approval");
    expect(((await callTool(g.base.href, token, "brain_read", { path: PATH })).data as { content: string }).content).toContain("Ссылка действует 24 часа.");
    expect(logged.map((entry) => entry.event)).toEqual(["observer", "applied"]);
  });

  it("writes nothing when the observer refuses", async () => {
    const { agent, logged, commits } = await setup();
    const before = commits();
    const result = await agent("Пишите на help@example.com.");
    expect(result.status).toBe("rejected");
    expect(result.reason).toContain("почта");
    expect(commits()).toBe(before);
    expect(logged).toEqual([{ event: "observer", role: "help-writer", path: PATH, ok: false, reason: "в тексте почта" }]);
  });

  it("refuses a path outside the signer zone and a call without the signer token", async () => {
    const { signerUrl, commits } = await setup();
    const before = commits();
    const outside = await fetch(new URL("/apply", signerUrl), { method: "POST", headers: { authorization: "Bearer signer-token" }, body: JSON.stringify({ path: "product/features/booking-limits.md", body: "Правка.", comment: "тест" }) });
    expect(outside.status).toBe(422);
    expect(((await outside.json()) as { status: string }).status).toBe("refused");
    const noToken = await fetch(new URL("/apply", signerUrl), { method: "POST", body: "{}" });
    expect(noToken.status).toBe(401);
    expect(commits()).toBe(before);
  });
});
