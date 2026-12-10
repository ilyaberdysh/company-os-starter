import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { openDb, recentCalls } from "./db.js";
import { GitRepo } from "./git.js";
import { parseDirectory } from "./people.js";
import { requireBrain } from "./startup.js";
import { issueToken, listTokens, revokePerson, revokeToken } from "./tokens.js";

/**
 * Команды администратора. Запускаются на сервере шлюза, рядом с его базой:
 *   node dist/cli.js token issue <id> [--days 90] [--label "текст"]   личный токен человека или сервисной роли, печатается один раз
 *   node dist/cli.js token list                                      токены без значений
 *   node dist/cli.js token revoke <id токена>
 *   node dist/cli.js token revoke-person <id человека>               отзывает все токены и OAuth-доступы человека
 *   node dist/cli.js calls [--limit 50] [--person <id>]               последние строки журнала вызовов
 */

const config = loadConfig();
const db = openDb(config.dbPath);
const [area, command, arg] = process.argv.slice(2);
const flag = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

if (area === "token" && command === "issue" && arg) {
  requireBrain(config, { files: true });
  await new GitRepo(config.brainDir, { url: config.brainGitUrl, branch: config.gitBranch, refreshMs: 0 }).fastForward();
  const { people } = parseDirectory(readFileSync(join(config.brainDir, "people.yaml"), "utf8"), readFileSync(join(config.brainDir, "roles.yaml"), "utf8"));
  if (!people.get(arg)?.active) {
    console.error(`${arg} is not an active entry of people.yaml`);
    process.exit(1);
  }
  const issued = issueToken(db, arg, Number(flag("days") ?? 90), flag("label"));
  console.log(JSON.stringify({ id: issued.id, person: arg, expires_at: issued.expiresAt }));
  console.log("Token (shown once, give it to the owner through a password manager):");
  console.log(issued.token);
} else if (area === "token" && command === "list") {
  console.table(listTokens(db));
} else if (area === "token" && command === "revoke" && arg) {
  console.log(revokeToken(db, Number(arg)) ? "revoked" : "not found or already revoked");
} else if (area === "token" && command === "revoke-person" && arg) {
  console.log(`revoked: ${revokePerson(db, arg)}`);
} else if (area === "calls") {
  for (const row of recentCalls(db, Number(flag("limit") ?? 50), flag("person"))) console.log(JSON.stringify(row));
} else {
  console.error("usage: token issue <id> [--days N] [--label T] | token list | token revoke <token id> | token revoke-person <id> | calls [--limit N] [--person id]");
  process.exit(1);
}
