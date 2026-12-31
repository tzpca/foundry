import { loadConfig } from "../config.js";
import { migrateAll } from "../db/migrate.js";

const config = loadConfig();
migrateAll(config.dataDir);
console.log("Migrations applied.");
