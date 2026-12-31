import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { systemClock } from "../../src/clock.js";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { lineTotalMinor } from "../../src/qty.js";
import { createPriceList, resolvePrice, upsertPriceListItem } from "../../src/modules/pricing/service.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { cleanup, seedDemo, tempDir } from "./helpers.js";

describe("AC-6 pricing", () => {
  it("resolves location contract, company contract, break, then list, and rejects overlaps", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    try {
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      const company = db.get<{ id: string }>("SELECT id FROM companies WHERE account_number = 'A-100'")!;
      const job = db.get<{ id: string }>("SELECT id FROM company_locations WHERE company_id = ? AND kind = 'job_site'", [company.id])!;
      const branch = db.get<{ id: string }>("SELECT id FROM company_locations WHERE company_id = ? AND kind = 'branch'", [company.id])!;

      const loc = resolvePrice(db, "USD", { companyId: company.id, locationId: job.id, skuId: sku.id, uomCode: "EA", qtyMilli: 1000, date: "2026-06-01" });
      assert.equal(loc.source, "contract");
      const companyPrice = resolvePrice(db, "USD", { companyId: company.id, locationId: branch.id, skuId: sku.id, uomCode: "EA", qtyMilli: 1000, date: "2026-06-01" });
      assert.equal(companyPrice.source, "contract");
      if (loc.source !== "price_unavailable" && companyPrice.source !== "price_unavailable") {
        assert.ok(loc.unitPriceMinor < companyPrice.unitPriceMinor);
      }
      const tier = resolvePrice(db, "USD", { companyId: company.id, locationId: branch.id, skuId: sku.id, uomCode: "EA", qtyMilli: 5000, date: "2026-06-01" });
      assert.equal(tier.source, "contract");
      if (tier.source !== "price_unavailable" && companyPrice.source !== "price_unavailable") {
        assert.ok(tier.unitPriceMinor < companyPrice.unitPriceMinor);
      }

      const other = db.get<{ id: string }>("SELECT id FROM companies WHERE account_number = 'B-200'")!;
      const brk = resolvePrice(db, "USD", { companyId: other.id, skuId: sku.id, uomCode: "EA", qtyMilli: 10000, date: "2026-06-01" });
      assert.equal(brk.source, "quantity_break");
      const list = resolvePrice(db, "USD", { companyId: other.id, skuId: sku.id, uomCode: "EA", qtyMilli: 1000, date: "2026-06-01" });
      assert.equal(list.source, "list");

      const missing = resolvePrice(db, "USD", { companyId: other.id, skuId: sku.id, uomCode: "CS", qtyMilli: 1000, date: "2026-06-01" });
      assert.equal(missing.source, "price_unavailable");

      const expired = resolvePrice(db, "USD", { companyId: other.id, skuId: sku.id, uomCode: "EA", qtyMilli: 1000, date: "2010-01-01" });
      assert.equal(expired.source, "price_unavailable");

      assert.equal(lineTotalMinor(199, 1500), 299);
      assert.equal(lineTotalMinor(1, 500), 1);

      const overlapList = createPriceList(db, systemClock(), {
        name: "Overlap contract",
        kind: "contract",
        companyId: company.id,
        effectiveFrom: "2020-01-01",
      }, null);
      assert.throws(
        () => upsertPriceListItem(db, systemClock(), String(overlapList!.id), { skuId: sku.id, uomCode: "EA", minQtyMilli: 1000, unitPriceMinor: 1 }, null),
        (error: { code?: string; status?: number }) => error.code === "price_overlap",
      );
      db.close();
    } finally {
      cleanup(dir);
    }
  });
});
