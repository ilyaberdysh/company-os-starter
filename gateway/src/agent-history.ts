import type { Config } from "./config.js";

/**
 * История изменений агента для полки: последние коммиты по путям его кода и промптов (поле code_paths в people.yaml).
 * Источник: GitHub API, репозиторий AGENT_HISTORY_REPO, токен AGENT_HISTORY_TOKEN только для чтения.
 * Ответ живёт в памяти час. Сбой GitHub не ломает страницу: берётся прошлый ответ, а если его нет, блок скрывается. Новая попытка через 5 минут.
 */

export interface AgentCommit {
  sha: string;
  date: string;
  author: string;
  title: string;
  url: string;
}

export const HISTORY_COMMITS = 5;
const TTL_MS = 3_600_000;
const FAILURE_TTL_MS = 300_000;
const TIMEOUT_MS = 4000;
const cache = new Map<string, { at: number; ttl: number; commits: AgentCommit[] | undefined }>();

export const clearAgentHistory = () => cache.clear();

const text = (value: unknown) => (typeof value === "string" ? value : "");

export async function agentHistory(config: Config, paths: string[], fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<AgentCommit[] | undefined> {
  if (!config.agentHistoryRepo || !config.agentHistoryToken || !paths.length) return undefined;
  const key = [config.agentHistoryRepo, ...paths].join("\n");
  const hit = cache.get(key);
  if (hit && now - hit.at < hit.ttl) return hit.commits;
  try {
    const found = new Map<string, AgentCommit>();
    for (const path of paths) {
      const res = await fetchImpl(`https://api.github.com/repos/${config.agentHistoryRepo}/commits?path=${encodeURIComponent(path)}&per_page=${HISTORY_COMMITS}`, {
        headers: { authorization: `Bearer ${config.agentHistoryToken}`, accept: "application/vnd.github+json", "user-agent": "company-os-gateway" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const data = (await res.json()) as unknown;
      if (!res.ok || !Array.isArray(data)) throw new Error("repository is not readable");
      for (const item of data as Array<{ sha?: unknown; html_url?: unknown; commit?: { message?: unknown; author?: { name?: unknown; date?: unknown } } }>) {
        const sha = text(item.sha);
        if (sha) found.set(sha, { sha, date: text(item.commit?.author?.date), author: text(item.commit?.author?.name), title: text(item.commit?.message).split("\n")[0]!, url: text(item.html_url) });
      }
    }
    const commits = [...found.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, HISTORY_COMMITS);
    cache.set(key, { at: now, ttl: TTL_MS, commits });
    return commits;
  } catch {
    cache.set(key, { at: now, ttl: FAILURE_TTL_MS, commits: hit?.commits });
    return hit?.commits;
  }
}
