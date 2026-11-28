import { describe, expect, it } from "vitest";
import { grantedTools, inZone, parseDirectory, readLabels, writeZones } from "./people.js";
import { PEOPLE, ROLES } from "./test-util.js";

const dir = parseDirectory(PEOPLE, ROLES);
const person = (id: string) => dir.people.get(id)!;

describe("people and roles", () => {
  it("reads public, own groups and reads labels only", () => {
    expect([...readLabels(person("boris"))].sort()).toEqual(["public", "sales", "team"]);
    expect([...readLabels(person("support-bot"))]).toEqual(["public"]);
    expect(readLabels(person("gleb")).size).toBe(0);
  });

  it("takes write folders from roles.yaml for people and from people.yaml for service roles", () => {
    expect(writeZones(person("boris"), dir.roles).sort()).toEqual(["product", "sales"]);
    expect(writeZones(person("anna"), dir.roles)).toContain("*");
    expect(writeZones(person("help-writer"), dir.roles)).toEqual(["support/public"]);
    expect(writeZones(person("gleb"), dir.roles)).toEqual([]);
  });

  it("matches a write folder by folder prefix, not by string prefix", () => {
    expect(inZone(["sales"], "sales/playbook/call.md")).toBe(true);
    expect(inZone(["sales"], "salesforce/notes.md")).toBe(false);
    expect(inZone(["*"], "anything/note.md")).toBe(true);
  });

  it("grants tools by person and by group, separately from reading and writing", () => {
    expect([...grantedTools(person("boris"), dir.roles)]).toEqual(["crm_deal"]);
    expect([...grantedTools(person("vera"), dir.roles)]).toEqual(["crm_deal"]);
    expect([...grantedTools(person("anna"), dir.roles)]).toEqual(["calls_recent"]);
  });

  it("rejects invalid people.yaml", () => {
    expect(() => parseDirectory("people:\n  - {id: x, name: X, email: x@example.com, groups: [ghost]}", ROLES)).toThrow(/ghost/);
    expect(() => parseDirectory("people:\n  - {id: x, name: X, email: x@example.com, write: [sales]}", ROLES)).toThrow(/write/);
    expect(() => parseDirectory("people:\n  - {id: x, name: X}", ROLES)).toThrow(/email/);
    expect(() => parseDirectory("people:\n  - {id: x, name: X, email: x@example.com}\n  - {id: x, name: Y, email: y@example.com}", ROLES)).toThrow(/duplicate/);
  });
});
