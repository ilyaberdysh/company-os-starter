import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.js";

const HINT = "Local try-out without accounts: scripts/demo.sh, or gateway/README.md, section «Запуск локально».";

const fail = (message: string): never => {
  console.error(`error: ${message}\n${HINT}`);
  process.exit(1);
};

/** Рабочая копия репозитория должна существовать или клонироваться из адреса: иначе понятное сообщение вместо стека. */
function requireRepo(name: "BRAIN" | "SKILLS", dir: string, url: string | undefined) {
  if (!existsSync(join(dir, ".git")) && !url) fail(`${name}_DIR=${dir} is not a git repository and ${name}_GIT_URL is not set. Point ${name}_DIR at a clone of your ${name === "BRAIN" ? "knowledge base" : "skills"} repository or set ${name}_GIT_URL.`);
}

export function requireBrain(config: Config, { files = false } = {}) {
  requireRepo("BRAIN", config.brainDir, config.brainGitUrl);
  if (files && existsSync(join(config.brainDir, ".git")) && !existsSync(join(config.brainDir, "people.yaml"))) fail(`BRAIN_DIR=${config.brainDir} has no people.yaml: this is not a knowledge base made from templates/brain.`);
}

export function requireSkills(config: Config) {
  if (config.skillsDir) requireRepo("SKILLS", config.skillsDir, config.skillsGitUrl);
}
