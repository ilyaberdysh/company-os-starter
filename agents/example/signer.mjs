#!/usr/bin/env node
// Подписант: обычный код без модели. Единственный участник, кроме шлюза, у кого есть APPROVAL_SECRET.
// Агент отправляет только путь, текст и комментарий. Хэши base и change подписант берёт у шлюза сам.
// Порядок: проверка зоны -> предпросмотр у шлюза -> наблюдатель -> подпись -> запись. Каждое решение пишется в журнал (stdout).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { callTool } from "./gateway-client.mjs";
import { review } from "./observer.mjs";

/** Тот же формат, что у signApproval в gateway/src/approval.ts. */
export function signApproval(secret, approval) {
  const payload = Buffer.from(JSON.stringify(approval)).toString("base64url");
  return `v1.${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

export function createSigner({ gatewayUrl, token, secret, allowedPrefix = "support/public", observe = review, ttlMs = 60_000, log = (entry) => console.log(JSON.stringify(entry)) }) {
  if (!secret || secret.length < 32) throw new Error("APPROVAL_SECRET must be at least 32 characters");
  return async function apply({ path, body, comment }) {
    const refuse = (status, reason) => {
      log({ event: "refused", path, reason });
      return { status, reason };
    };
    if (typeof path !== "string" || !path.endsWith(".md") || path.includes("..") || !path.startsWith(`${allowedPrefix}/`)) return refuse("refused", `путь вне зоны ${allowedPrefix}`);
    if (typeof body !== "string" || typeof comment !== "string" || !comment) return refuse("refused", "нужны body и comment");

    const me = await callTool(gatewayUrl, token, "whoami");
    const before = await callTool(gatewayUrl, token, "brain_read", { path });
    if (me.status !== 200 || before.status !== 200) return refuse("error", "шлюз не отдал роль или заметку");
    const params = { path, body, comment };
    const preview = await callTool(gatewayUrl, token, "brain_write", params);
    if (preview.data.status !== "needs_approval") return refuse("error", preview.data.message ?? "шлюз не вернул needs_approval");

    const verdict = await observe({ path, before: before.data, after: preview.data.text, comment });
    log({ event: "observer", role: me.data.id, path, ok: verdict.ok, reason: verdict.reason ?? null });
    if (!verdict.ok) return { status: "rejected", reason: verdict.reason };

    const approval = signApproval(secret, { role: me.data.id, path, base: preview.data.base, change: preview.data.change, exp: Date.now() + ttlMs });
    const applied = await callTool(gatewayUrl, token, "brain_write", { ...params, approval });
    log({ event: "applied", role: me.data.id, path, status: applied.data.status ?? "error" });
    return applied.data;
  };
}

const digest = (value) => createHash("sha256").update(value).digest();

export function startSignerServer({ apply, signerToken, port = 8080, host = "0.0.0.0" }) {
  const server = http.createServer(async (req, res) => {
    const send = (code, data) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.method !== "POST" || req.url !== "/apply") return send(404, { error: "not found" });
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${signerToken}`))) return send(401, { error: "unauthorized" });
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 200_000) return send(413, { error: "too large" });
    }
    try {
      const result = await apply(JSON.parse(text));
      send(result.status === "applied" ? 200 : 422, result);
    } catch (error) {
      send(400, { error: String(error.message ?? error).slice(0, 200) });
    }
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const need = (name) => process.env[name] ?? (console.error(`Нет переменной ${name}`), process.exit(1));
  const apply = createSigner({ gatewayUrl: need("GATEWAY_URL"), token: need("GATEWAY_TOKEN"), secret: need("APPROVAL_SECRET"), allowedPrefix: process.env.SIGNER_ALLOWED_PREFIX });
  await startSignerServer({ apply, signerToken: need("SIGNER_TOKEN"), port: Number(process.env.PORT ?? 8080) });
  console.error("Подписант слушает /apply");
}
