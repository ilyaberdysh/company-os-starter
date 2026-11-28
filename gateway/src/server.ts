import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Brain } from "./brain.js";
import type { Config } from "./config.js";
import { logCall } from "./db.js";
import { errorCode, HTTP_STATUS } from "./errors.js";
import { serverInstructions } from "./instructions.js";
import { isOAuthAccessToken, oauthHandler, verifyOAuthAccess, wwwAuthenticate, canUseOAuth } from "./oauth.js";
import type { Person } from "./people.js";
import { RateLimiter } from "./rate-limit.js";
import type { Skills } from "./skills.js";
import { ssoEnabled } from "./sso.js";
import { verifyToken, type TokenRecord } from "./tokens.js";
import { tools, toolsFor, type ToolContext, type ToolDef, type ToolName } from "./tools.js";

/**
 * HTTP-сервер шлюза:
 * - POST /mcp: MCP через Streamable HTTP, без сессий. Каждый запрос несёт токен: OAuth-доступ или личный токен.
 * - POST /v1/tools/<инструмент>: тот же инструмент без MCP, для скриптов и облачных агентов. Те же права, лимит и журнал.
 * - пути OAuth (oauth.ts) и GET /health.
 * Каждый вызов проходит runTool: лимит токена, проверка параметров, запуск, строка журнала.
 */

export interface Deps {
  config: Config;
  db: DatabaseSync;
  brain: Brain;
  skills?: Skills;
  fetchImpl?: typeof fetch;
}

interface Caller {
  person: Person;
  token: TokenRecord;
}

type Outcome = { ok: true; result: unknown; text: string } | { ok: false; code: string; error: string; retryAfter?: number };

const BODY_LIMIT = 1_000_000;

async function runTool(deps: Deps, limiters: { human: RateLimiter; service: RateLimiter }, { person, token }: Caller, name: ToolName, args: unknown): Promise<Outcome> {
  const started = Date.now();
  const def = tools[name] as unknown as ToolDef;
  const service = person.kind === "service";
  const limited = (service ? limiters.service : limiters.human).take(token.id, started);
  let outcome: Outcome;
  if (limited !== true) {
    outcome = { ok: false, code: "rate_limited", retryAfter: limited, error: "rate_limited: too many calls per minute for this token" };
  } else {
    try {
      const parsed = z.object(def.schema).safeParse(args ?? {});
      if (!parsed.success) throw Object.assign(new Error(`invalid params: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"} ${i.message}`).join("; ")}`), { code: "invalid_input" });
      const ctx: ToolContext = { config: deps.config, db: deps.db, brain: deps.brain, skills: deps.skills, person, tokenExpiresAt: token.expiresAt, fetchImpl: deps.fetchImpl };
      const result = await def.run(parsed.data, ctx);
      outcome = { ok: true, result, text: typeof result === "string" ? result : JSON.stringify(result, null, 1) };
    } catch (e) {
      const code = (e as { code?: unknown }).code === "invalid_input" ? "invalid_input" : errorCode(e);
      outcome = { ok: false, code, error: e instanceof Error ? e.message : String(e) };
    }
  }
  const params = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  logCall(deps.db, {
    started,
    personId: person.id,
    kind: person.kind,
    tokenId: token.id,
    tool: name,
    params: def.logParams ? def.logParams(params) : params,
    ...(outcome.ok ? {} : { error: { code: outcome.code, message: outcome.error } }),
  });
  return outcome;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > BODY_LIMIT) throw new Error("body too large");
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));

/** Личный токен или OAuth-доступ. Человек должен быть в people.yaml и активен. Через OAuth входят только люди. */
function authenticate(deps: Deps, req: IncomingMessage): Caller | undefined {
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  if (!bearer) return undefined;
  const oauth = isOAuthAccessToken(bearer);
  const token = oauth ? verifyOAuthAccess(deps.db, bearer) : verifyToken(deps.db, bearer);
  const person = token && deps.brain.directory.people.get(token.personId);
  const allowed = oauth ? canUseOAuth(person) : !!person?.active;
  return token && person && allowed ? { person, token } : undefined;
}

const INSTRUCTIONS_METHODS = new Set(["initialize", "server/discover"]);

async function buildMcp(deps: Deps, call: (caller: Caller, name: ToolName, args: unknown) => Promise<Outcome>, caller: Caller, withInstructions: boolean) {
  const instructions = withInstructions ? await serverInstructions(caller.person, deps.skills) : undefined;
  const mcp = new McpServer({ name: "company-os-gateway", title: "Company OS", version: "0.1.0" }, instructions ? { instructions } : {});
  for (const name of toolsFor(caller.person, deps.brain)) {
    const def = tools[name] as unknown as ToolDef;
    const handler = async (args: unknown) => {
      const outcome = await call(caller, name, args);
      return outcome.ok ? { content: [{ type: "text" as const, text: outcome.text }] } : { isError: true, content: [{ type: "text" as const, text: outcome.error }] };
    };
    mcp.registerTool(name, { description: def.description, inputSchema: z.object(def.schema) }, handler as never);
  }
  return mcp;
}

export function createGateway(deps: Deps): Server {
  const limiters = { human: new RateLimiter(deps.config.humanRateLimitPerMinute), service: new RateLimiter(deps.config.serviceRateLimitPerMinute) };
  const call = (caller: Caller, name: ToolName, args: unknown) => runTool(deps, limiters, caller, name, args);
  const oauth = oauthHandler({ config: deps.config, db: deps.db, people: () => deps.brain.directory.people, fetchImpl: deps.fetchImpl });
  const mcpHandler = toNodeHandler(
    createMcpHandler(({ authInfo }) => {
      const extra = authInfo?.extra as unknown as { caller: Caller; withInstructions: boolean };
      return buildMcp(deps, call, extra.caller, extra.withInstructions);
    }, { legacy: "stateless", maxRequestBodySize: BODY_LIMIT }),
  );

  return createServer(async (req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    try {
      const url = new URL(req.url ?? "/", "http://gateway");
      if (await oauth(req, res, url)) return;
      if (url.pathname === "/health") return send(res, 200, { status: "ok" });
      const restTool = /^\/v1\/tools\/([a-z_]+)$/.exec(url.pathname)?.[1];
      if (url.pathname !== "/mcp" && !restTool) return send(res, 404, { error: "not found" });
      if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });

      await deps.brain.sync();
      const caller = authenticate(deps, req);
      if (!caller) {
        const challenge = ssoEnabled(deps.config) ? { "www-authenticate": wwwAuthenticate(deps.config, !!req.headers.authorization) } : undefined;
        return send(res, 401, { error: "invalid, expired or revoked token" }, challenge);
      }

      if (restTool) {
        const name = toolsFor(caller.person, deps.brain).find((t) => t === restTool);
        if (!name) return send(res, 403, { error: "forbidden", message: `tool ${restTool} is not available for your role` });
        const outcome = await call(caller, name, await readBody(req));
        if (outcome.ok) return send(res, 200, outcome.result);
        return send(res, HTTP_STATUS[outcome.code] ?? 500, { error: outcome.code, message: outcome.error }, outcome.code === "rate_limited" && !outcome.ok && outcome.retryAfter ? { "retry-after": String(outcome.retryAfter) } : {});
      }

      const body = await readBody(req);
      const withInstructions = [body].flat().some((m) => INSTRUCTIONS_METHODS.has(String((m as { method?: unknown } | undefined)?.method)));
      const auth: AuthInfo = { token: "", clientId: String(caller.token.id), scopes: [], extra: { caller, withInstructions } as unknown as Record<string, unknown> };
      await mcpHandler(Object.assign(req, { auth }), res, body);
    } catch (e) {
      if (!res.headersSent) send(res, 400, { error: e instanceof Error ? e.message : "bad request" });
    }
  });
}
