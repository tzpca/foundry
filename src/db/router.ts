import { mkdirSync } from "node:fs";
import type { Clock } from "../clock.js";
import { systemClock } from "../clock.js";
import { migrateTenantDb } from "./migrate.js";
import { tenantDbPath, tenantFilesRoot } from "./paths.js";
import type { SqliteDb } from "./sqlite.js";

export type TenantContext = {
  tenant: {
    id: string;
    slug: string;
    name: string;
    status: "active" | "suspended";
    currency: string;
  };
  db: SqliteDb;
  fileRoot: string;
};

export class ConnectionRouter {
  private readonly connections = new Map<string, SqliteDb>();
  readonly openedPaths: string[] = [];

  constructor(
    private readonly dataDir: string,
    private readonly clock: Clock = systemClock(),
  ) {}

  openTenant(tenant: TenantContext["tenant"]): TenantContext {
    let db = this.connections.get(tenant.id);
    if (!db) {
      const path = tenantDbPath(this.dataDir, tenant.id);
      this.openedPaths.push(path);
      db = migrateTenantDb(this.dataDir, tenant.id, this.clock);
      this.connections.set(tenant.id, db);
    }
    const fileRoot = tenantFilesRoot(this.dataDir, tenant.id);
    mkdirSync(fileRoot, { recursive: true });
    return { tenant, db, fileRoot };
  }

  closeTenant(tenantId: string): void {
    const db = this.connections.get(tenantId);
    if (db) {
      db.close();
      this.connections.delete(tenantId);
    }
  }

  closeAll(): void {
    for (const db of this.connections.values()) db.close();
    this.connections.clear();
  }
}
