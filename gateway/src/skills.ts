import { parse } from "yaml";
import { ToolError } from "./errors.js";
import type { GitRepo } from "./git.js";
import { readLabels, type Person } from "./people.js";

/**
 * Скиллы отделов из репозитория скиллов: skills/<отдел>/<скилл>/SKILL.md и файлы рядом.
 * Кто видит: skills/common видят все. skills/<отдел> видят те, у кого группа <отдел> или <отдел> в reads.
 * AGENTS.md в корне репозитория — правила для агента. Агент читает их через open("AGENTS.md"), главные правила стоят в instructions MCP (instructions.ts).
 */

export interface Skill {
  /** <отдел>/<скилл> */
  name: string;
  department: string;
  description: string;
  owner?: string;
  files: string[];
}

function frontmatter(text: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return {};
  try {
    const value = parse(match[1] ?? "");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function canSee(person: Person, department: string): boolean {
  return person.active && (department === "common" || readLabels(person).has(department));
}

export class Skills {
  private catalog: { sha: string; skills: Skill[] } | undefined;

  constructor(readonly repo: GitRepo) {}

  async all(): Promise<Skill[]> {
    await this.repo.refresh();
    const sha = await this.repo.head();
    if (this.catalog?.sha === sha) return this.catalog.skills;
    const files = await this.repo.files();
    const skills: Skill[] = [];
    for (const file of files) {
      const match = /^skills\/([a-z0-9-]+)\/([a-z0-9-]+)\/SKILL\.md$/.exec(file);
      if (!match) continue;
      const front = frontmatter((await this.repo.read(file)) ?? "");
      const dir = `skills/${match[1]}/${match[2]}/`;
      skills.push({
        name: `${match[1]}/${match[2]}`,
        department: match[1]!,
        description: String(front.description ?? "").replace(/\s+/g, " ").trim(),
        ...(front.owner === undefined ? {} : { owner: String(front.owner) }),
        files: files.filter((f) => f.startsWith(dir)).map((f) => f.slice(dir.length)),
      });
    }
    this.catalog = { sha, skills };
    return skills;
  }

  /** Скиллы, которые видит человек: сначала common и его отделы. */
  async visible(person: Person): Promise<Skill[]> {
    const groups = new Set(person.groups);
    const rank = (s: Skill) => (s.department === "common" ? 0 : groups.has(s.department) ? 1 : 2);
    return (await this.all()).filter((s) => canSee(person, s.department)).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }

  async read(person: Person, name: string, file = "SKILL.md") {
    const skill = (await this.all()).find((s) => s.name === name);
    if (!skill || !canSee(person, skill.department) || !skill.files.includes(file)) throw new ToolError("not_found", "skill or file not found or no access. open(\"skills/\") shows your skills");
    return { skill: skill.name, file, files: skill.files, content: (await this.repo.read(`skills/${skill.name}/${file}`)) ?? "" };
  }

  async agentsMd(): Promise<string | undefined> {
    await this.repo.refresh();
    return (await this.repo.read("AGENTS.md"))?.trim() || undefined;
  }
}
