// Вызов инструмента шлюза через REST. Токен роли приходит из окружения процесса, не из кода и не из промпта.
export async function callTool(gatewayUrl, token, name, args = {}) {
  const res = await fetch(new URL(`/v1/tools/${name}`, gatewayUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
