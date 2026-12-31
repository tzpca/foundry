import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const dir = join(process.cwd(), "tests/e2e");
const specs = existsSync(dir)
  ? readdirSync(dir).filter((name) => name.endsWith(".spec.ts") || name.endsWith(".spec.js"))
  : [];

if (specs.length === 0) {
  console.log("No Playwright specs in tests/e2e; skipping end-to-end tests.");
  process.exit(0);
}

const result = spawnSync("npx", ["playwright", "test"], { stdio: "inherit", shell: false });
process.exit(result.status ?? 1);
