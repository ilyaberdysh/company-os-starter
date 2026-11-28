import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { GitRepo } from "./git.js";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" });

test("fastForward picks up a commit pushed to the remote and keeps a local commit that is not pushed yet", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-ff-"));
  const remote = join(root, "remote.git");
  const clone = join(root, "clone");
  const other = join(root, "other");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "--quiet", remote, other]);
  writeFileSync(join(other, "people.yaml"), "people: []\n");
  git(other, "add", ".");
  git(other, "commit", "--quiet", "-m", "init");
  git(other, "push", "--quiet", "origin", "HEAD:main");
  execFileSync("git", ["clone", "--quiet", "--branch", "main", remote, clone]);
  const repo = new GitRepo(clone, { url: remote, branch: "main", refreshMs: 0 });

  writeFileSync(join(other, "people.yaml"), "people: [new]\n");
  git(other, "commit", "--quiet", "-am", "add person");
  git(other, "push", "--quiet", "origin", "HEAD:main");
  await repo.fastForward();
  expect(readFileSync(join(clone, "people.yaml"), "utf8")).toBe("people: [new]\n");

  writeFileSync(join(clone, "local.md"), "local\n");
  git(clone, "add", ".");
  git(clone, "commit", "--quiet", "-m", "local, not pushed");
  const before = git(clone, "rev-parse", "HEAD");
  await repo.fastForward();
  expect(git(clone, "rev-parse", "HEAD")).toBe(before);
});
