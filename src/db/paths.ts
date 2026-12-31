import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function migrationsRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "migrations");
}

export function platformDbPath(dataDir: string): string {
  return join(dataDir, "platform.sqlite");
}

export function tenantDbPath(dataDir: string, tenantId: string): string {
  return join(dataDir, "tenants", `${tenantId}.sqlite`);
}

export function tenantFilesRoot(dataDir: string, tenantId: string): string {
  return join(dataDir, "tenants", tenantId, "files");
}

export function ensureDataLayout(dataDir: string): void {
  mkdirSync(join(dataDir, "tenants"), { recursive: true });
}
