/** Ошибка инструмента. code попадает в журнал и в HTTP-статус REST. */
export class ToolError extends Error {
  constructor(
    readonly code: "invalid_input" | "forbidden" | "not_found" | "conflict" | "not_configured" | "upstream",
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export const HTTP_STATUS: Record<string, number> = { rate_limited: 429, invalid_input: 400, forbidden: 403, not_found: 404, conflict: 409, not_configured: 503, upstream: 502 };

export const errorCode = (e: unknown) => (e instanceof ToolError ? e.code : "error");
