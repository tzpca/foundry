import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isoNow, systemClock, type Clock } from "../clock.js";
import { SqliteDb } from "./sqlite.js";
import { ensureDataLayout, migrationsRoot, platformDbPath, tenantDbPath, tenantFilesRoot } from "./paths.js";
import { mkdirSync } from "node:fs";

function migrationFiles(kind: "platform" | "tenant"): string[] {
  const dir = join(migrationsRoot(), kind);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

export function applyMigrations(db: SqliteDb, kind: "platform" | "tenant", clock: Clock = systemClock()): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const applied = new Set(db.all<{ id: string }>("SELECT id FROM schema_migrations").map((row) => String(row.id)));
  for (const file of migrationFiles(kind)) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(migrationsRoot(), kind, file), "utf8");
    db.transaction(() => {
      db.exec(sql);
      db.run("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)", [file, isoNow(clock)]);
    });
  }
}

export function openPlatformDb(dataDir: string, clock: Clock = systemClock()): SqliteDb {
  ensureDataLayout(dataDir);
  const db = new SqliteDb(platformDbPath(dataDir));
  applyMigrations(db, "platform", clock);
  return db;
}

export function migrateTenantDb(dataDir: string, tenantId: string, clock: Clock = systemClock()): SqliteDb {
  ensureDataLayout(dataDir);
  mkdirSync(tenantFilesRoot(dataDir, tenantId), { recursive: true });
  const db = new SqliteDb(tenantDbPath(dataDir, tenantId));
  applyMigrations(db, "tenant", clock);
  return db;
}

export function migrateAll(dataDir: string, clock: Clock = systemClock()): void {
  const platform = openPlatformDb(dataDir, clock);
  try {
    const tenants = platform.all<{ id: string }>("SELECT id FROM tenants");
    for (const tenant of tenants) {
      const db = migrateTenantDb(dataDir, String(tenant.id), clock);
      db.close();
    }
  } finally {
    platform.close();
  }
}
