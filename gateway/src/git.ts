import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { ToolError } from "./errors.js";

const exec = promisify(execFile);

/**
 * С GIT_TOKEN в окружении git берёт токен из переменной через credential helper (HTTPS, например fine-grained token GitHub).
 * Токен не попадает в аргументы команды, адрес репозитория и журнал. Без GIT_TOKEN доступ задаёт окружение git (например, GIT_SSH_COMMAND с deploy key).
 */
const TOKEN_HELPER = ["-c", "credential.helper=", "-c", 'credential.helper=!f() { echo username=x-access-token; echo "password=$GIT_TOKEN"; }; f'];
const run = (file: string, args: string[], opts: { maxBuffer?: number } = {}) => exec(file, process.env.GIT_TOKEN ? [...TOKEN_HELPER, ...args] : args, opts);

/**
 * Рабочая копия git-репозитория на диске шлюза: база знаний или скиллы.
 * С адресом (url) шлюз клонирует репозиторий при старте и забирает изменения раз в refreshMs.
 * Без адреса папка считается локальным репозиторием: так шлюз работает в тестах и при локальном запуске.
 * Доступ к удалённому репозиторию (deploy key или токен) задаёт окружение git, а не код шлюза. Адрес в журнал не пишется.
 */
export class GitRepo {
  private lastFetch = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly dir: string,
    private opts: { url?: string; branch: string; refreshMs: number; author?: { name: string; email: string } },
  ) {}

  private git(args: string[]) {
    return run("git", ["-C", this.dir, ...args], { maxBuffer: 64 * 1024 * 1024 }).then((r) => r.stdout.trim());
  }

  /** Клонирует репозиторий, если папки ещё нет. */
  async init(): Promise<void> {
    if (existsSync(join(this.dir, ".git"))) return;
    if (!this.opts.url) throw new Error(`${this.dir} is not a git repository and no git URL is set`);
    await mkdir(dirname(this.dir), { recursive: true });
    await run("git", ["clone", "--quiet", "--branch", this.opts.branch, this.opts.url, this.dir]);
    this.lastFetch = Date.now();
  }

  /** Подтягивает удалённую ветку, если прошло больше refreshMs (force — сразу). Шлюз единственный пишет в ветку, поэтому локальная копия сбрасывается на удалённую. */
  async refresh(force = false): Promise<void> {
    if (!this.opts.url || (!force && Date.now() - this.lastFetch < this.opts.refreshMs)) return;
    this.lastFetch = Date.now();
    await this.git(["fetch", "--quiet", "origin", this.opts.branch]);
    await this.git(["reset", "--quiet", "--hard", `origin/${this.opts.branch}`]);
  }

  /** Для CLI: забирает удалённую ветку без reset. Коммит шлюза, который ещё не ушёл в push, не теряется. */
  async fastForward(): Promise<void> {
    if (!this.opts.url) return;
    await this.git(["fetch", "--quiet", "origin", this.opts.branch]);
    await this.git(["merge", "--quiet", "--ff-only", `origin/${this.opts.branch}`]);
  }

  head(): Promise<string> {
    return this.git(["rev-parse", "HEAD"]);
  }

  /** Список файлов репозитория на HEAD. */
  async files(): Promise<string[]> {
    const out = await this.git(["ls-files", "-z"]);
    return out.split("\0").filter(Boolean);
  }

  async read(path: string): Promise<string | undefined> {
    try {
      return await readFile(join(this.dir, path), "utf8");
    } catch {
      return undefined;
    }
  }

  /**
   * Записывает один или несколько файлов одним коммитом. Записи идут по очереди.
   * before у каждого файла — текст, который видел предпросмотр (undefined — файла не было). Файл изменился: conflict, ничего не пишется.
   * Push отклонён: локальная копия сбрасывается на удалённую, ошибка conflict.
   */
  commit(changes: Array<{ path: string; content: string; before: string | undefined }>, message: string): Promise<string> {
    const next = this.queue.then(async () => {
      await this.refresh(true);
      for (const change of changes) if ((await this.read(change.path)) !== change.before) throw new ToolError("conflict", `${change.path} changed after the preview: make a new preview`);
      for (const change of changes) {
        const file = join(this.dir, change.path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, change.content, "utf8");
      }
      await this.git(["add", "--", ...changes.map((c) => c.path)]);
      const author = this.opts.author ?? { name: "Company OS Gateway", email: "gateway@example.com" };
      await this.git(["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "commit", "--quiet", "-m", message]);
      if (this.opts.url) {
        try {
          await this.git(["push", "--quiet", "origin", `HEAD:${this.opts.branch}`]);
        } catch {
          await this.refresh(true);
          throw new ToolError("conflict", "push rejected: the branch moved. Make a new preview");
        }
      }
      return this.head();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}
