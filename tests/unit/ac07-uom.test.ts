import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { validateOrderUom } from "../../src/modules/catalog/uom.js";
import { baseQtyMilli } from "../../src/qty.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { AppError } from "../../src/errors.js";
import { cleanup, seedDemo, tempDir } from "./helpers.js";

describe("AC-7 UOM", () => {
  it("converts quantities and rejects non-sellable or invalid increments", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    try {
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      const box = validateOrderUom(db, sku.id, "BX", 2000);
      assert.equal(box.baseQtyMilli, 200000);
      assert.equal(baseQtyMilli(2000, 100000), 200000);
      db.run("UPDATE sku_uoms SET sellable = 0 WHERE sku_id = ? AND uom_code = 'PL'", [sku.id]);
      assert.throws(() => validateOrderUom(db, sku.id, "PL", 1000), (error: unknown) => error instanceof AppError && error.code === "invalid_uom");
      db.run("UPDATE sku_uoms SET min_qty_milli = 2000, qty_increment_milli = 2000 WHERE sku_id = ? AND uom_code = 'EA'", [sku.id]);
      assert.throws(() => validateOrderUom(db, sku.id, "EA", 1000), (error: unknown) => error instanceof AppError && error.code === "quantity_rule");
      assert.throws(() => validateOrderUom(db, sku.id, "EA", 3000), (error: unknown) => error instanceof AppError && error.code === "quantity_rule");
      db.close();
    } finally {
      cleanup(dir);
    }
  });
});
