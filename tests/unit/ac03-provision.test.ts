import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { openPlatformDb } from "../../src/db/migrate.js";
import { tenantDbPath } from "../../src/db/paths.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { runSeed } from "../../seed/run.js";
import { cleanup, tempDir, TEST_PASSWORD } from "./helpers.js";

describe("AC-3 provisioning", () => {
  it("creates a tenant via CLI, rejects bad slugs, and seed requires a password and is idempotent", async () => {
    const dir = tempDir();
    try {
      const created = spawnSync("npx", ["tsx", "src/cli/tenant-create.ts", "--slug", "acme-demo", "--name", "Acme Demo", "--currency", "USD"], {
        env: { ...process.env, FOUNDRY_DATA_DIR: dir, FOUNDRY_NEW_USER_PASSWORD: TEST_PASSWORD },
        encoding: "utf8",
      });
      assert.equal(created.status, 0, created.stderr);
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "acme-demo");
      assert.ok(tenant);
      assert.equal(existsSync(tenantDbPath(dir, tenant!.id)), true);
      platform.close();

      const dup = spawnSync("npx", ["tsx", "src/cli/tenant-create.ts", "--slug", "acme-demo", "--name", "Acme Demo", "--currency", "USD"], {
        env: { ...process.env, FOUNDRY_DATA_DIR: dir, FOUNDRY_NEW_USER_PASSWORD: TEST_PASSWORD },
        encoding: "utf8",
      });
      assert.notEqual(dup.status, 0);

      const bad = spawnSync("npx", ["tsx", "src/cli/tenant-create.ts", "--slug", "NO", "--name", "Bad", "--currency", "USD"], {
        env: { ...process.env, FOUNDRY_DATA_DIR: dir, FOUNDRY_NEW_USER_PASSWORD: TEST_PASSWORD },
        encoding: "utf8",
      });
      assert.notEqual(bad.status, 0);
      const badChars = spawnSync("npx", ["tsx", "src/cli/tenant-create.ts", "--slug", "BAD_SLUG", "--name", "Bad", "--currency", "USD"], {
        env: { ...process.env, FOUNDRY_DATA_DIR: dir, FOUNDRY_NEW_USER_PASSWORD: TEST_PASSWORD },
        encoding: "utf8",
      });
      assert.notEqual(badChars.status, 0);

      await assert.rejects(() => runSeed(dir, {}), /FOUNDRY_DEMO_PASSWORD/);
      await runSeed(dir, { FOUNDRY_DEMO_PASSWORD: TEST_PASSWORD });
      await runSeed(dir, { FOUNDRY_DEMO_PASSWORD: TEST_PASSWORD });
      const again = openPlatformDb(dir);
      const count = again.get<{ n: number }>("SELECT COUNT(*) AS n FROM tenants WHERE slug IN ('northline','harbor')");
      assert.equal(Number(count?.n), 2);
      again.close();
    } finally {
      cleanup(dir);
    }
  });
});
