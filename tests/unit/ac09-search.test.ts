import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { searchSkus } from "../../src/modules/catalog/search.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

describe("AC-9 search", () => {
  it("matches keywords, combines parametric filters, hides discontinued SKUs, and enforces pagination", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const company = db.get<{ id: string }>("SELECT id FROM companies WHERE account_number = 'A-100'")!;
      const viewer = { role: "buyer" as const, companyId: company.id };
      const keyword = searchSkus(db, viewer, { q: "hex bolt", equals: {}, ranges: {}, limit: 25, offset: 0 });
      assert.ok(keyword.total >= 1);
      const mfr = searchSkus(db, viewer, { q: "Example Fastener", equals: {}, ranges: {}, limit: 25, offset: 0 });
      assert.ok(mfr.total >= 1);
      const pn = searchSkus(db, viewer, { q: "MFG-SHARED-100", equals: {}, ranges: {}, limit: 25, offset: 0 });
      assert.ok(pn.items.some((sku) => sku.sku === "SHARED-100"));
      const orFilter = searchSkus(db, viewer, { equals: { diameter: ["1/4", "3/8"] }, ranges: {}, limit: 100, offset: 0 });
      const andFilter = searchSkus(db, viewer, { equals: { diameter: ["1/4"], material: ["steel"] }, ranges: {}, limit: 100, offset: 0 });
      assert.ok(orFilter.total >= andFilter.total);
      const range = searchSkus(db, viewer, { equals: {}, ranges: { length: { min: 2000, max: 4000 } }, limit: 100, offset: 0 });
      assert.ok(range.total >= 1);
      const hidden = searchSkus(db, viewer, { q: "NO-026", equals: {}, ranges: {}, limit: 25, offset: 0 });
      assert.equal(hidden.items.some((sku) => sku.sku === "NO-026"), false);
      db.close();

      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const page = await app.inject({ method: "GET", url: "/v1/t/northline/catalog/skus?limit=200", headers: { cookie: buyer.cookie } });
      assert.equal(page.statusCode, 200);
      assert.equal((page.json() as { limit: number }).limit, 100);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
