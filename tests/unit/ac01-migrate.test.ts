import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { migrateAll, migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { platformDbPath, tenantDbPath } from "../../src/db/paths.js";
import { createTenantRecord } from "../../src/platform/registry.js";
import { systemClock } from "../../src/clock.js";
import { cleanup, tempDir } from "./helpers.js";

describe("AC-1 migrate", () => {
  it("creates control-plane and tenant DBs, is idempotent, enforces FKs and append-only triggers", () => {
    const dir = tempDir();
    try {
      const platform = openPlatformDb(dir);
      const tenant = createTenantRecord(platform, { slug: "alpha", name: "Alpha", currency: "USD" }, systemClock());
      platform.close();
      migrateAll(dir);
      migrateAll(dir);
      assert.equal(existsSync(platformDbPath(dir)), true);
      assert.equal(existsSync(tenantDbPath(dir, tenant.id)), true);
      const db = migrateTenantDb(dir, tenant.id);
      const fk = db.get<{ foreign_keys: number }>("PRAGMA foreign_keys");
      assert.equal(Number(fk?.foreign_keys), 1);
      const cols = db.all<{ name: string }>("PRAGMA table_info(skus)").map((row) => row.name);
      assert.equal(cols.includes("tenant_id"), false);
      const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
      for (const table of tables) {
        const info = db.all<{ name: string }>(`PRAGMA table_info(${table.name})`);
        assert.equal(info.some((col) => col.name === "tenant_id"), false);
      }
      db.run(
        "INSERT INTO audit_events (id, actor_user_id, action, target_type, target_id, summary, created_at) VALUES ('a1', NULL, 'x', 'y', NULL, 'z', '2026-01-01T00:00:00.000Z')",
      );
      assert.throws(() => db.run("UPDATE audit_events SET summary = 'nope' WHERE id = 'a1'"));
      assert.throws(() => db.run("DELETE FROM audit_events WHERE id = 'a1'"));
      db.run(
        `INSERT INTO companies (id, account_number, name, status, default_payment_terms_code, created_at, updated_at)
         VALUES ('c1', 'A1', 'Co', 'active', 'NET_30', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      );
      db.run(
        `INSERT INTO company_locations (id, company_id, kind, code, name, address_line1, city, region, postal_code, country, status)
         VALUES ('l1', 'c1', 'branch', 'BR', 'Branch', '1 Example Way', 'Sample City', 'EX', '00000', 'US', 'active')`,
      );
      db.run(
        `INSERT INTO users (id, email, display_name, password_hash, password_salt, role, company_id, status, created_at, updated_at)
         VALUES ('u1', 'buyer@example.com', 'Buyer', 'h', 's', 'buyer', 'c1', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      );
      db.run(
        `INSERT INTO orders (id, number, kind, company_id, location_id, buyer_user_id, status, currency, subtotal_minor, created_at, updated_at, version)
         VALUES ('o1', 'SO-000099', 'order', 'c1', 'l1', 'u1', 'submitted', 'USD', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
      );
      db.run(
        "INSERT INTO order_status_events (id, order_id, from_status, to_status, note, actor_user_id, created_at) VALUES ('e1', 'o1', NULL, 'submitted', NULL, 'u1', '2026-01-01T00:00:00.000Z')",
      );
      assert.throws(() => db.run("UPDATE order_status_events SET note = 'nope' WHERE id = 'e1'"));
      assert.throws(() => db.run("DELETE FROM order_status_events WHERE id = 'e1'"));
      db.close();
    } finally {
      cleanup(dir);
    }
  });
});
