import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { tenantDbPath } from "../../src/db/paths.js";
import { cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

describe("AC-2 isolation", () => {
  it("keeps tenant databases separate and returns identical 404s for unknown and suspended slugs", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const foundry = (app as unknown as { foundry: { platform: { all: Function; run: Function }; router: { openedPaths: string[] } } }).foundry;
      const tenants = foundry.platform.all("SELECT id, slug FROM tenants") as { id: string; slug: string }[];
      assert.equal(tenants.length, 2);
      const north = tenants.find((row) => row.slug === "northline")!;
      const harbor = tenants.find((row) => row.slug === "harbor")!;
      assert.notEqual(tenantDbPath(dir, north.id), tenantDbPath(dir, harbor.id));

      const unknown = await app.inject({ method: "GET", url: "/v1/t/missing/auth/me" });
      foundry.platform.run("UPDATE tenants SET status = 'suspended' WHERE slug = 'harbor'");
      const suspended = await app.inject({ method: "GET", url: "/v1/t/harbor/auth/me" });
      assert.equal(unknown.statusCode, 404);
      assert.equal(suspended.statusCode, 404);
      assert.equal(unknown.body, suspended.body);

      const northSku = await app.inject({ method: "GET", url: "/v1/t/northline/catalog/lookup?partNumber=SHARED-100" });
      assert.equal(northSku.statusCode, 401);

      writeFileSync(tenantDbPath(dir, harbor.id), "corrupt");
      const stillNorth = await app.inject({ method: "POST", url: "/v1/t/northline/auth/login", payload: { email: "admin@northline.example.com", password: "UnitTestPass1" } });
      assert.equal(stillNorth.statusCode, 200);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
