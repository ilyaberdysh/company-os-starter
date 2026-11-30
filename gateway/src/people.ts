import { parse } from "yaml";
import { z } from "zod";

/**
 * Люди и роли компании. Оба файла лежат в корне базы знаний и меняются через PR в базу:
 * - people.yaml: кто есть, его почта для входа, группы, дополнительное чтение (reads) и инструменты (tools);
 * - roles.yaml: группы, их папки записи (write) и инструменты группы (tools).
 * Чтение, запись и инструменты задаются отдельно. Группа даёт чтение метки с её именем, запись в папки из roles.yaml и инструменты группы.
 * reads даёт только чтение. tools даёт только инструменты.
 */

const id = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/);

const personSchema = z
  .object({
    id,
    name: z.string().trim().min(1),
    email: z.string().trim().toLowerCase().email().optional(),
    groups: z.array(z.string().min(1)).default([]),
    reads: z.array(z.string().min(1)).optional(),
    tools: z.array(z.string().min(1)).optional(),
    active: z.boolean().default(true),
    kind: z.enum(["human", "service"]).default("human"),
    /** Только для сервисной роли: папки записи. Людям папки задаёт roles.yaml. */
    write: z.array(z.string().min(1)).optional(),
    /** Только для сервисной роли: approval — запись только с подписью доверенного кода, direct — без подписи. */
    write_mode: z.enum(["approval", "direct"]).optional(),
    description: z.string().optional(),
    /** Только для сервисной роли, для полки агентов: кто отвечает, где работает, пути кода и промптов в репозитории AGENT_HISTORY_REPO. */
    owner: z.string().optional(),
    runs: z.string().optional(),
    code_paths: z.array(z.string().min(1)).max(10).optional(),
  })
  .strict()
  .refine((p) => p.kind === "service" || p.write === undefined, { message: "write is only for kind: service (people get folders from roles.yaml)", path: ["write"] })
  .refine((p) => p.kind === "service" || p.write_mode === undefined, { message: "write_mode is only for kind: service", path: ["write_mode"] })
  .refine((p) => p.kind === "service" || !!p.email, { message: "email is required for people: they sign in with it", path: ["email"] })
  .refine((p) => p.kind !== "service" || p.reads === undefined, { message: "reads is not for kind: service: use groups", path: ["reads"] });

export type Person = z.infer<typeof personSchema>;

const rolesSchema = z.object({
  groups: z.record(
    z.string().regex(/^[a-z][a-z0-9-]*$/),
    z
      .object({ description: z.string().optional(), write: z.array(z.string()).default([]), tools: z.array(z.string()).default([]) })
      .nullable()
      .transform((g) => g ?? { write: [], tools: [] }),
  ),
});

export type Roles = z.infer<typeof rolesSchema>;

export interface Directory {
  people: Map<string, Person>;
  roles: Roles;
}

export function parseDirectory(peopleYaml: string, rolesYaml: string): Directory {
  const roles = rolesSchema.parse(parse(rolesYaml) ?? {});
  const list = z.object({ people: z.array(personSchema) }).parse(parse(peopleYaml) ?? {}).people;
  const people = new Map<string, Person>();
  const emails = new Set<string>();
  for (const person of list) {
    if (people.has(person.id)) throw new Error(`people.yaml: duplicate id ${person.id}`);
    if (person.email && emails.has(person.email)) throw new Error(`people.yaml: duplicate email for ${person.id}`);
    for (const group of person.groups) if (!(group in roles.groups)) throw new Error(`people.yaml: ${person.id}: group ${group} is not in roles.yaml`);
    if (person.email) emails.add(person.email);
    people.set(person.id, person);
  }
  return { people, roles };
}

export const isService = (p: Person) => p.kind === "service";

/** Метки доступа, которые человек читает: public, его группы и reads. Неактивный не читает ничего. */
export function readLabels(person: Person): Set<string> {
  if (!person.active) return new Set();
  return new Set(["public", ...person.groups, ...(person.reads ?? [])]);
}

export const canRead = (access: string[], labels: Set<string>) => access.some((a) => labels.has(a));

/** Папки записи: для людей из roles.yaml по группам, для сервисной роли из её поля write. "*" — все папки. */
export function writeZones(person: Person, roles: Roles): string[] {
  if (!person.active) return [];
  if (isService(person)) return [...(person.write ?? [])];
  return [...new Set(person.groups.flatMap((g) => roles.groups[g]?.write ?? []))];
}

export const inZone = (zones: string[], path: string) => zones.some((zone) => zone === "*" || path.startsWith(zone.replace(/\/+$/, "") + "/"));

/** Закрытые инструменты, выданные человеку полем tools или группой (roles.yaml, поле tools). */
export function grantedTools(person: Person, roles: Roles): Set<string> {
  if (!person.active) return new Set();
  return new Set([...(person.tools ?? []), ...(isService(person) ? [] : person.groups.flatMap((g) => roles.groups[g]?.tools ?? []))]);
}
