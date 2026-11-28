/** Лимит вызовов в минуту на токен: скользящее окно 60 секунд в памяти процесса. */
export class RateLimiter {
  private calls = new Map<number, number[]>();

  constructor(private perMinute: number) {}

  /** true, если вызов разрешён. Иначе число секунд до свободного места в окне. */
  take(key: number, now = Date.now()): true | number {
    let times = this.calls.get(key);
    if (!times) {
      if (this.calls.size > 10_000) this.calls.clear();
      this.calls.set(key, (times = []));
    }
    while (times.length && times[0]! <= now - 60_000) times.shift();
    if (times.length >= this.perMinute) return Math.max(1, Math.ceil((times[0]! + 60_000 - now) / 1000));
    times.push(now);
    return true;
  }
}
