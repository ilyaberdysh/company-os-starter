#!/usr/bin/env node
// Писатель: агент под сервисной ролью. Читает заметку через шлюз, просит модель подготовить правку и предлагает её подписанту.
// У агента нет ключа подписи (APPROVAL_SECRET) и нет права записи без подписи: сам он только читает и предлагает.
import { pathToFileURL } from "node:url";
import { callTool } from "./gateway-client.mjs";
import { callModel as defaultModel } from "./model.mjs";

export async function runAgent({ gatewayUrl, token, signerUrl, signerToken, task, callModel = defaultModel }) {
  const read = await callTool(gatewayUrl, token, "brain_read", { path: task.path });
  if (read.status !== 200) return { status: "error", step: "brain_read", detail: read.data };
  const body = await callModel({ role: "writer", task, note: read.data });
  const comment = `Агент: ${task.instruction.slice(0, 200)}`;
  const res = await fetch(new URL("/apply", signerUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${signerToken}`, "content-type": "application/json" },
    body: JSON.stringify({ path: task.path, body, comment }),
  });
  return { http: res.status, ...(await res.json().catch(() => ({}))) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const need = (name) => process.env[name] ?? (console.error(`Нет переменной ${name}`), process.exit(1));
  const result = await runAgent({
    gatewayUrl: need("GATEWAY_URL"),
    token: need("GATEWAY_TOKEN"),
    signerUrl: need("SIGNER_URL"),
    signerToken: need("SIGNER_TOKEN"),
    task: { path: need("TASK_PATH"), instruction: need("TASK_INSTRUCTION") },
  });
  console.log(JSON.stringify(result));
}
