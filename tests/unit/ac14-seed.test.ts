import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { resolvePrice } from "../../src/modules/pricing/service.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { cleanup, seedDemo, tempDir } from "./helpers.js";

describe("AC-14 seed", () => {
  it("creates both demo tenants with fictional data and different shared-SKU prices", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    try {
      const platform = openPlatformDb(dir);
      const north = getTenantBySlug(platform, "northline")!;
      const harbor = getTenantBySlug(platform, "harbor")!;
      platform.close();
      assert.equal(north.currency, "USD");
      assert.equal(harbor.currency, "CAD");

      const inspect = (tenantId: string, currency: string) => {
        const db = migrateTenantDb(dir, tenantId);
        const users = db.all<{ email: string }>("SELECT email FROM users");
        assert.ok(users.length >= 6);
        assert.equal(users.every((user) => user.email.endsWith("@example.com") || user.email.endsWith(".example.com")), true);
        const companies = db.all("SELECT id FROM companies");
        assert.ok(companies.length >= 2);
        for (const company of companies as { id: string }[]) {
          const locs = db.all("SELECT kind FROM company_locations WHERE company_id = ?", [company.id]);
          assert.ok(locs.length >= 2);
          const buyers = db.all("SELECT id FROM users WHERE company_id = ? AND role = 'buyer'", [company.id]);
          assert.ok(buyers.length >= 2);
        }
        const skus = db.all("SELECT id FROM skus");
        assert.ok(skus.length >= 25);
        const cats = db.all("SELECT id FROM categories");
        assert.ok(cats.length >= 3);
        const shared = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
        const company = db.get<{ id: string }>("SELECT id FROM companies WHERE account_number = 'B-200'")!;
        const price = resolvePrice(db, currency, { companyId: company.id, skuId: shared.id, uomCode: "EA", qtyMilli: 1000, date: "2026-06-01" });
        db.close();
        return price;
      };
      const northPrice = inspect(north.id, "USD");
      const harborPrice = inspect(harbor.id, "CAD");
      assert.equal(northPrice.source, "list");
      assert.equal(harborPrice.source, "list");
      if (northPrice.source !== "price_unavailable" && harborPrice.source !== "price_unavailable") {
        assert.notEqual(northPrice.unitPriceMinor, harborPrice.unitPriceMinor);
      }
    } finally {
      cleanup(dir);
    }
  });
});
