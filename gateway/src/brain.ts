import { DatabaseSync } from "node:sqlite";
import { ToolError } from "./errors.js";
import type { GitRepo } from "./git.js";
import { accessOf, parseNote, type Note } from "./notes.js";
import { canRead, parseDirectory, readLabels, type Directory, type Person } from "./people.js";

/**
 * База знаний на диске шлюза: заметки, people.yaml и roles.yaml из одного git-репозитория.
 * Поиск: полнотекстовый индекс SQLite FTS5 в памяти. Индекс пересобирается, когда меняется коммит HEAD.
 * Каждый ответ проверяет метку access по файлу, а не по индексу.
 */

export interface SearchResult {
  path: string;
  title: string;
  access: string[];
  snippet: string;
}

/** Слова запроса для FTS5. Длинные слова режутся до основы с префиксом: так находятся другие окончания. */
export function ftsQuery(query: string): string {
  const terms = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map((t) => (t.length > 5 ? `"${t.slice(0, -2)}"*` : `"${t}"`));
  return [...new Set(terms)].join(" OR ");
}

export function safePath(path: string): string {
  const normalized = path.trim().replace(/^\.?\/+/, "");
  if (!normalized.endsWith(".md") || normalized.split("/").some((part) => part === ".." || part === "" || part.startsWith("."))) throw new ToolError("invalid_input", "path: a relative path to a .md file, for example sales/playbook/discovery-call.md");
  return normalized;
}

const NOT_NOTES = new Set(["README.md", "AGENTS.md", "RULES.md", "CONTRIBUTING.md", "company-os-plan.md"]);

export class Brain {
  private index: DatabaseSync | undefined;
  private indexedSha: string | undefined;
  private building: Promise<void> | undefined;
  directory: Directory = { people: new Map(), roles: { groups: {} } };

  constructor(readonly repo: GitRepo) {}

  /** Забирает изменения и пересобирает индекс и справочник людей, если коммит сменился. Ошибка в people.yaml оставляет прежний справочник. */
  async sync(force = false): Promise<void> {
    await this.repo.refresh(force);
    const sha = await this.repo.head();
    if (sha === this.indexedSha) return;
    this.building ??= this.rebuild(sha).finally(() => (this.building = undefined));
    await this.building;
  }

  private async rebuild(sha: string) {
    const [peopleText, rolesText] = await Promise.all([this.repo.read("people.yaml"), this.repo.read("roles.yaml")]);
    try {
      this.directory = parseDirectory(peopleText ?? "people: []", rolesText ?? "groups: {}");
    } catch (e) {
      console.error(JSON.stringify({ msg: "people.yaml or roles.yaml is invalid, keeping the previous version", error: e instanceof Error ? e.message.slice(0, 500) : String(e) }));
    }
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE notes USING fts5(path UNINDEXED, title, body, access UNINDEXED, tokenize='unicode61 remove_diacritics 2')");
    const insert = db.prepare("INSERT INTO notes (path, title, body, access) VALUES (?, ?, ?, ?)");
    db.exec("BEGIN");
    for (const path of await this.repo.files()) {
      if (!path.endsWith(".md") || NOT_NOTES.has(path) || path.startsWith(".")) continue;
      const note = parseNote(path, (await this.repo.read(path)) ?? "");
      insert.run(path, String(note.meta.title ?? ""), note.body, JSON.stringify(accessOf(note.meta)));
    }
    db.exec("COMMIT");
    this.index?.close();
    this.index = db;
    this.indexedSha = sha;
  }

  /** Метки, которые можно ставить в access: public и все группы roles.yaml. */
  labels(): Set<string> {
    return new Set(["public", ...Object.keys(this.directory.roles.groups)]);
  }

  async note(path: string): Promise<Note | undefined> {
    const text = await this.repo.read(path);
    return text === undefined ? undefined : parseNote(path, text);
  }

  async search(person: Person, query: string, limit: number): Promise<SearchResult[]> {
    await this.sync();
    const match = ftsQuery(query);
    if (!match || !this.index) return [];
    const labels = readLabels(person);
    const rows = this.index
      .prepare("SELECT path, title, access, snippet(notes, 2, '', '', '…', 24) AS snippet FROM notes WHERE notes MATCH ? ORDER BY bm25(notes, 0, 5, 1, 0) LIMIT ?")
      .all(match, limit * 10) as Array<{ path: string; title: string; access: string; snippet: string }>;
    const results: SearchResult[] = [];
    for (const row of rows) {
      if (results.length >= limit) break;
      const note = await this.note(row.path);
      if (!note || !canRead(accessOf(note.meta), labels)) continue;
      results.push({ path: row.path, title: row.title, access: accessOf(note.meta), snippet: row.snippet });
    }
    return results;
  }

  async read(person: Person, rawPath: string) {
    await this.sync();
    const path = safePath(rawPath);
    const note = await this.note(path);
    if (!note || !canRead(accessOf(note.meta), readLabels(person))) throw new ToolError("not_found", "note not found or no access");
    return { path, ...note.meta, content: note.body };
  }
}
