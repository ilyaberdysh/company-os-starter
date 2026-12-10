import { Brain } from "./brain.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { GitRepo } from "./git.js";
import { createGateway } from "./server.js";
import { Skills } from "./skills.js";
import { requireBrain, requireSkills } from "./startup.js";

const config = loadConfig();
requireBrain(config);
requireSkills(config);
const author = { name: config.commitName, email: config.commitEmail };
const brain = new Brain(new GitRepo(config.brainDir, { url: config.brainGitUrl, branch: config.gitBranch, refreshMs: config.refreshSeconds * 1000, author }));
await brain.repo.init();
await brain.sync(true);
let skills: Skills | undefined;
if (config.skillsDir) {
  skills = new Skills(new GitRepo(config.skillsDir, { url: config.skillsGitUrl, branch: config.gitBranch, refreshMs: config.refreshSeconds * 1000 }));
  await skills.repo.init();
}
const db = openDb(config.dbPath);
createGateway({ config, db, brain, skills }).listen(config.port, () => {
  console.log(JSON.stringify({ msg: "gateway listening", port: config.port, people: brain.directory.people.size, skills: !!skills }));
});
