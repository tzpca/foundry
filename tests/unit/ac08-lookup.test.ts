import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { lookupPartNumber } from "../../src/modules/catalog/lookup.js";
import { addCrossReference } from "../../src/modules/catalog/service.js";
import { systemClock } from "../../src/clock.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { cleanup, seedDemo, tempDir } from "./helpers.js";

describe("AC-8 lookup", () => {
  it("normalizes part numbers, respects match order, hides other companies, and reports ambiguity", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    try {
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const companyA = db.get<{ id: string }>("SELECT id FROM companies WHERE account_number = 'A-100'")!;
      const companyB = db.get<{ id: string }>("SELECT id FROM companies WHERE account_number = 'B-200'")!;
      const buyerA = { role: "buyer" as const, companyId: companyA.id };
      const buyerB = { role: "buyer" as const, companyId: companyB.id };

      const sku = lookupPartNumber(db, "shared-100", buyerA);
      assert.equal(sku.status, "ok");
      const dist = lookupPartNumber(db, "dist shared 100", buyerA);
      assert.equal(dist.status, "ok");
      const mfr = lookupPartNumber(db, "mfg_shared.100", buyerA);
      assert.equal(mfr.status, "ok");
      const own = lookupPartNumber(db, "CUST-SHARED-9", buyerA);
      assert.equal(own.status, "ok");
      const hidden = lookupPartNumber(db, "CUST-SHARED-9", buyerB);
      assert.equal(hidden.status, "unknown_part_number");

      const otherSku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'NO-002'")!;
      addCrossReference(db, systemClock(), { skuId: otherSku.id, kind: "distributor", partNumber: "SHARED-100" }, null);
      const ambiguous = lookupPartNumber(db, "SHARED-100", buyerA);
      assert.equal(ambiguous.status, "ok");
      const distAmbiguous = lookupPartNumber(db, "DIST-SHARED-100", buyerA);
      addCrossReference(db, systemClock(), { skuId: otherSku.id, kind: "distributor", partNumber: "DIST-SHARED-100" }, null);
      const amb = lookupPartNumber(db, "DIST-SHARED-100", buyerA);
      assert.equal(amb.status, "ambiguous_part_number");
      db.close();
    } finally {
      cleanup(dir);
    }
  });
});
