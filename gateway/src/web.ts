import type { ServerResponse } from "node:http";

/** Общие части веб-страниц шлюза: вход и полка агентов. Страницы без скриптов и внешних ресурсов. */

export const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#fafaf8;color:#1c1c1a}
header{display:flex;justify-content:space-between;align-items:center;padding:12px 24px;border-bottom:1px solid #e3e2dc;background:#fff}
main{max-width:880px;margin:0 auto;padding:24px}h1{font-size:28px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 8px}
a{color:#0b57d0}code{background:#eeede8;padding:1px 5px;border-radius:4px}.muted{color:#6b6a63}.small{font-size:14px}
.card,.tile{background:#fff;border:1px solid #e3e2dc;border-radius:8px;padding:12px 16px}.tiles{display:grid;gap:12px;margin-top:16px}
dl{display:grid;grid-template-columns:200px 1fr;gap:8px 16px;margin:0}dt{color:#6b6a63}dd{margin:0}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 8px;border-bottom:1px solid #eeede8}
.ok{color:#146c2e}.bad{color:#b3261e}button{font:inherit;padding:4px 12px}
@media (prefers-color-scheme:dark){body{background:#161614;color:#ecebe6}header,.card,.tile{background:#1f1f1c;border-color:#34332e}a{color:#8ab4f8}code{background:#2a2a26}td,th{border-color:#2a2a26}.muted,dt{color:#a3a29a}.ok{color:#6fd08c}.bad{color:#f2b8b5}}
@media (max-width:600px){dl{grid-template-columns:1fr}header{padding:12px}}`;

export const page = (title: string, body: string, header = "") =>
  `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><header><a href="/agents"><b>Company OS</b></a>${header}</header><main>${body}</main></body></html>`;

const SECURITY = { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'", "cache-control": "no-store", "x-frame-options": "DENY" };

export const html = (res: ServerResponse, status: number, body: string, headers: Record<string, string | string[]> = {}) =>
  void res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...SECURITY, ...headers }).end(body);
