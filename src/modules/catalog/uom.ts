import type { SqliteDb } from "../../db/sqlite.js";
import { AppError } from "../../errors.js";
import { assertQtyRules, baseQtyMilli } from "../../qty.js";

export type SkuUom = {
  sku_id: string;
  uom_code: string;
  factor_to_base_milli: number;
  sellable: number;
  min_qty_milli: number;
  qty_increment_milli: number;
};

export function getSkuUom(db: SqliteDb, skuId: string, uomCode: string): SkuUom | undefined {
  return db.get<SkuUom>(
    "SELECT sku_id, uom_code, factor_to_base_milli, sellable, min_qty_milli, qty_increment_milli FROM sku_uoms WHERE sku_id = ? AND uom_code = ?",
    [skuId, uomCode],
  );
}

export function listSkuUoms(db: SqliteDb, skuId: string): SkuUom[] {
  return db.all<SkuUom>(
    "SELECT sku_id, uom_code, factor_to_base_milli, sellable, min_qty_milli, qty_increment_milli FROM sku_uoms WHERE sku_id = ? ORDER BY uom_code",
    [skuId],
  );
}

export function validateOrderUom(db: SqliteDb, skuId: string, uomCode: string, qtyMilli: number): { uom: SkuUom; baseQtyMilli: number } {
  const uom = getSkuUom(db, skuId, uomCode);
  if (!uom) throw new AppError(400, "invalid_uom", "UOM is not defined for this SKU.");
  if (!uom.sellable) throw new AppError(400, "invalid_uom", "This UOM is not sellable.");
  try {
    assertQtyRules(qtyMilli, uom.min_qty_milli, uom.qty_increment_milli);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(400, "quantity_rule", "Quantity does not meet the minimum or increment for this UOM.");
  }
  return { uom, baseQtyMilli: baseQtyMilli(qtyMilli, uom.factor_to_base_milli) };
}
