import { existsSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";

const hasAgentExample = existsSync(new URL("../agents/example/agent.mjs", import.meta.url));

export default defineConfig({
  test: { include: ["src/**/*.test.ts"], exclude: [...configDefaults.exclude, ...(hasAgentExample ? [] : ["src/agent-example.test.ts"])] },
});
