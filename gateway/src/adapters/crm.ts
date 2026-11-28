import type { Config } from "../config.js";
import { ToolError } from "../errors.js";

/**
 * Пример инструмента-адаптера: читает сделку из CRM по id.
 * Ключ CRM_API_KEY живёт только в окружении шлюза. Модель получает только поля из FIELDS: без контактов и персональных данных.
 * Как сделать свой адаптер: docs/add-a-tool.md.
 */

const FIELDS = ["id", "title", "stage", "amount", "currency", "owner", "updated_at"] as const;

export async function crmDeal(config: Config, dealId: string, fetchImpl: typeof fetch = fetch): Promise<Record<string, unknown>> {
  if (!config.crmBaseUrl || !config.crmApiKey) throw new ToolError("not_configured", "CRM is not connected: CRM_BASE_URL and CRM_API_KEY are not set on the gateway");
  const url = new URL(`deals/${encodeURIComponent(dealId)}`, config.crmBaseUrl.replace(/\/?$/, "/"));
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { authorization: `Bearer ${config.crmApiKey}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new ToolError("upstream", "CRM did not answer");
  }
  if (res.status === 404) throw new ToolError("not_found", `deal ${dealId} not found`);
  if (!res.ok) throw new ToolError("upstream", `CRM answered HTTP ${res.status}`);
  const deal = (await res.json()) as Record<string, unknown>;
  return Object.fromEntries(FIELDS.filter((f) => deal[f] !== undefined).map((f) => [f, deal[f]]));
}
