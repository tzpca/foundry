import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../config.js";

const config = loadConfig();
try {
  const seedUrl = pathToFileURL(join(process.cwd(), "seed/run.ts")).href;
  const mod = (await import(seedUrl)) as { runSeed: (dataDir: string) => Promise<void> };
  await mod.runSeed(config.dataDir);
  console.log("Seed complete.");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
