#!/usr/bin/env node
// ТОЛЬКО ДЛЯ ЛОКАЛЬНОЙ ПРОВЕРКИ. В прод не ставить: мок пускает любого, кто назовёт почту.
// Замена Google и другого SSO: OIDC-провайдер из одного файла без зависимостей. Образ шлюза его не содержит.
// Запуск и настройка шлюза: gateway/dev/README.md.
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";

const page = (body) => `<!doctype html><meta charset="utf-8"><title>OIDC-мок</title><body style="font:16px system-ui;max-width:520px;margin:10vh auto"><p><b>OIDC-мок: только для локальной проверки.</b></p>${body}`;
const esc = (value) => String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export function startMock({ port = 9000, clientId = "mock-client", clientSecret = "mock-secret", email, host = "127.0.0.1" } = {}) {
  let issuer = "";
  const codes = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    if (url.pathname === "/auth" && req.method === "GET") {
      const who = email ?? url.searchParams.get("email");
      if (!who) {
        const hidden = [...url.searchParams].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(`<form method="get" action="/auth">${hidden}<input name="email" placeholder="почта сотрудника" autofocus> <button>Войти</button></form>`));
        return;
      }
      const code = randomBytes(16).toString("base64url");
      codes.set(code, { nonce: url.searchParams.get("nonce"), challenge: url.searchParams.get("code_challenge"), email: who.toLowerCase() });
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.href }).end();
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let text = "";
      req.on("data", (chunk) => (text += chunk));
      req.on("end", () => {
        const form = new URLSearchParams(text);
        const entry = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const verified = entry && createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === entry.challenge;
        if (!entry || !verified || form.get("client_id") !== clientId || form.get("client_secret") !== clientSecret) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const claims = { iss: issuer, aud: clientId, exp: Math.floor(Date.now() / 1000) + 300, nonce: entry.nonce, email: entry.email, email_verified: true, hd: entry.email.split("@")[1] };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id_token: [part({ alg: "none" }), part(claims), "mock"].join(".") }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) =>
    server.listen(port, host, () => {
      issuer = `http://localhost:${server.address().port}`;
      resolve({ server, issuer, port: server.address().port });
    }),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.env.NODE_ENV === "production") {
    console.error("OIDC-мок не запускается при NODE_ENV=production.");
    process.exit(1);
  }
  const port = Number(process.env.MOCK_PORT ?? 9000);
  const { issuer } = await startMock({ port, clientId: process.env.MOCK_CLIENT_ID, clientSecret: process.env.MOCK_CLIENT_SECRET, email: process.env.MOCK_EMAIL });
  console.error(`OIDC-мок слушает ${issuer} (только 127.0.0.1). Только для локальной проверки, в прод не ставить.`);
}
