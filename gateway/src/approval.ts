import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Подпись разрешения на запись для сервисной роли с write_mode: approval.
 * Подписывает доверенный код вне модели (например, сервис-подписант после «ок» независимого наблюдателя).
 * Шлюз проверяет подпись ключом APPROVAL_SECRET. Модель ключа не видит и подпись подделать не может.
 * Подпись привязана к роли, файлу, версии файла до правки (base) и самой правке (change) и действует до exp.
 */

export interface Approval {
  role: string;
  path: string;
  base: string;
  change: string;
  /** Время окончания, миллисекунды Unix. */
  exp: number;
}

const mac = (secret: string, payload: string) => createHmac("sha256", secret).update(payload).digest("base64url");

export function signApproval(secret: string, approval: Approval): string {
  const payload = Buffer.from(JSON.stringify(approval)).toString("base64url");
  return `v1.${payload}.${mac(secret, payload)}`;
}

/** true, если подпись верна, не истекла и выдана на эту правку. */
export function checkApproval(secret: string, token: string, expected: Omit<Approval, "exp">, now = Date.now()): boolean {
  const [version, payload, signature] = token.split(".");
  if (version !== "v1" || !payload || !signature) return false;
  const want = Buffer.from(mac(secret, payload));
  const got = Buffer.from(signature);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
  let data: Approval;
  try {
    data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Approval;
  } catch {
    return false;
  }
  return data.exp > now && data.role === expected.role && data.path === expected.path && data.base === expected.base && data.change === expected.change;
}
