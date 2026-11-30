import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { agentHistory } from "./agent-history.js";
import type { Brain } from "./brain.js";
import type { Config } from "./config.js";
import { agentActivity, agentCalls } from "./db.js";
import { isService, readLabels, writeZones, type Person } from "./people.js";
import { ssoEnabled } from "./sso.js";
import { toolsFor } from "./tools.js";
import { sessionPerson, type WebDeps } from "./web-auth.js";
import { esc, html, page } from "./web.js";

/**
 * Полка агентов: страницы для людей, вошедших через SSO (web-auth.ts).
 * GET /agents — список сервисных ролей. GET /agents/<id> — страница агента:
 * кто отвечает и где работает, доступ (что читает, куда пишет, какие инструменты), работа за 7 дней, последние изменения из git.
 * Последние вызовы видят только люди из группы admin. Параметров вызовов и текстов ошибок на странице нет.
 * Доступ считает тот же код, что применяет шлюз (people.ts, toolsFor), а не копия правил.
 */

export interface ShelfDeps extends WebDeps {
  brain: Brain;
  db: DatabaseSync;
  config: Config;
}

const DAYS = 7;
const ADMIN_GROUP = "admin";

const when = (iso: string | null) => (iso ? iso.slice(0, 16).replace("T", " ") + " UTC" : "—");
const codes = (list: string[]) => (list.length ? list.map((x) => `<code>${esc(x)}</code>`).join(" ") : '<span class="muted">нет</span>');
const crumbs = (...parts: string[]) => `<p class="small muted"><a href="/agents">Агенты</a>${parts.map((p) => ` / ${esc(p)}`).join("")}</p>`;
const header = (person: Person) => `<form method="post" action="/logout" class="small">${esc(person.name)} <button>Выйти</button></form>`;

const agentsOf = (deps: ShelfDeps) => [...deps.brain.directory.people.values()].filter((p) => p.active && isService(p)).sort((a, b) => a.name.localeCompare(b.name, "ru"));

function listPage(deps: ShelfDeps, viewer: Person): string {
  const tiles = agentsOf(deps).map((agent) => {
    const activity = agentActivity(deps.db, agent.id, DAYS);
    return `<div class="tile"><h3><a href="/agents/${encodeURIComponent(agent.id)}">${esc(agent.name)}</a></h3><p>${esc(agent.description ?? "Сервисная роль шлюза.")}</p><p class="small muted">${esc(agent.owner ?? "владелец не указан")} · вызовов за ${DAYS} дней: ${activity.calls}${activity.errors ? ` · <span class="bad">ошибок: ${activity.errors}</span>` : ""}</p></div>`;
  });
  return page("Агенты", `<h1>Агенты</h1><p class="muted">Кто работает за людей: что делает, кто отвечает, что может и сколько работал за неделю.</p><div class="tiles">${tiles.join("") || '<p class="muted">Сервисных ролей в people.yaml пока нет.</p>'}</div>`, header(viewer));
}

async function agentPage(deps: ShelfDeps, viewer: Person, agent: Person): Promise<string> {
  const { brain, db, config } = deps;
  const tools = toolsFor(agent, brain);
  const reads = tools.includes("brain_read");
  const zones = tools.includes("brain_write") ? writeZones(agent, brain.directory.roles) : [];
  const access = `<h2>Доступ</h2><div class="card"><dl><dt>Читает в базе знаний</dt><dd>${reads ? codes([...readLabels(agent)]) : '<span class="muted">базу не читает</span>'}</dd><dt>Пишет в базу знаний</dt><dd>${zones.length ? `${codes(zones)} <span class="muted small">${agent.write_mode === "direct" ? "сразу" : "только с подписью доверенного кода"}</span>` : '<span class="muted">никуда</span>'}</dd><dt>Инструменты</dt><dd>${codes(tools)}</dd></dl></div>`;

  const activity = agentActivity(db, agent.id, DAYS);
  const work = `<h2>Работа за ${DAYS} дней</h2><div class="card"><dl><dt>Вызовов</dt><dd>${activity.calls}${activity.errors ? ` <span class="bad">ошибок: ${activity.errors}</span>` : ""}</dd><dt>Последний вызов</dt><dd>${activity.lastCallAt ? esc(when(activity.lastCallAt)) : '<span class="muted">за неделю не было</span>'}</dd><dt>По инструментам</dt><dd>${activity.byTool.length ? activity.byTool.map((t) => `<code>${esc(t.tool)}</code> ${t.calls}`).join(" · ") : '<span class="muted">нет</span>'}</dd></dl></div>`;

  const calls = viewer.groups.includes(ADMIN_GROUP)
    ? `<h2>Последние вызовы</h2><p class="muted small">Из журнала шлюза, только группе ${ADMIN_GROUP}. Параметры и тексты ошибок не показываются: в них бывают данные клиентов.</p>${
        agentCalls(db, agent.id).length
          ? `<table>${agentCalls(db, agent.id)
              .map((c) => `<tr><td>${esc(when(c.ts))}</td><td><code>${esc(c.tool)}</code></td><td>${c.status === "ok" ? '<span class="ok">ок</span>' : `<span class="bad">ошибка · ${esc(c.error_code ?? "error")}</span>`}</td><td>${c.duration_ms} мс</td></tr>`)
              .join("")}</table>`
          : '<p class="muted">Вызовов ещё не было.</p>'
      }`
    : "";

  const title = "<h2>Последние изменения</h2>";
  const commits = agent.code_paths?.length ? await agentHistory(config, agent.code_paths, deps.fetchImpl) : undefined;
  const history = !agent.code_paths?.length || !config.agentHistoryRepo
    ? `${title}<p class="muted">История не подключена: задайте code_paths у агента и AGENT_HISTORY_REPO у шлюза.</p>`
    : commits?.length
      ? `${title}<p class="muted small">Коммиты по ${codes(agent.code_paths)}.</p><table>${commits.map((c) => `<tr><td>${esc(when(c.date))}</td><td>${c.url.startsWith("https://") ? `<a href="${esc(c.url)}" rel="noreferrer">${esc(c.title)}</a>` : esc(c.title)}</td><td class="muted small">${esc(c.author)}</td></tr>`).join("")}</table>`
      : "";

  const info = `<div class="card"><dl><dt>Владелец</dt><dd>${esc(agent.owner ?? "не указан")}</dd><dt>Где работает</dt><dd>${esc(agent.runs ?? "не указано")}</dd><dt>Роль в шлюзе</dt><dd><code>${esc(agent.id)}</code></dd></dl></div>`;
  return page(agent.name, `${crumbs(agent.name)}<h1>${esc(agent.name)}</h1><p>${esc(agent.description ?? "Сервисная роль шлюза.")}</p>${info}${access}${work}${calls}${history}`, header(viewer));
}

/** Обработчик /agents и /agents/<id>. Возвращает false для чужих путей. Без входа отправляет на /login. */
export function shelfHandler(deps: ShelfDeps) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const match = /^\/agents(?:\/([^/]+))?\/?$/.exec(url.pathname);
    if (!match) return false;
    if (req.method !== "GET") {
      html(res, 405, page("Ошибка", "<h1>Метод не разрешён</h1>"));
      return true;
    }
    if (!ssoEnabled(deps.config)) {
      html(res, 404, page("Полка недоступна", "<h1>Полка недоступна</h1><p>Вход не настроен: у шлюза нет SSO_CLIENT_ID и SSO_CLIENT_SECRET.</p>"));
      return true;
    }
    await deps.brain.sync();
    const viewer = sessionPerson(deps, req);
    if (!viewer) {
      res.writeHead(303, { location: "/login", "cache-control": "no-store" }).end();
      return true;
    }
    if (!match[1]) {
      html(res, 200, listPage(deps, viewer));
      return true;
    }
    const agent = agentsOf(deps).find((a) => a.id === decodeURIComponent(match[1]!));
    if (!agent) html(res, 404, page("Агент не найден", `${crumbs()}<h1>Агент не найден</h1>`, header(viewer)));
    else html(res, 200, await agentPage(deps, viewer, agent));
    return true;
  };
}
