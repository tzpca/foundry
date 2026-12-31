import { isoNow, type Clock } from "../../clock.js";
import { normalizePartNumber } from "../../crypto.js";
import type { SqliteDb } from "../../db/sqlite.js";
import { AppError } from "../../errors.js";
import { newId } from "../../ids.js";
import { requirePositiveInteger, requireSafeInteger } from "../../integers.js";
import type { Role } from "../../platform/types.js";
import { writeAudit } from "../audit/service.js";
import { resolvePrice } from "../pricing/service.js";
import { listSkuDocuments } from "./documents.js";
import { listSkuUoms } from "./uom.js";

export function getSku(db: SqliteDb, id: string) {
  return db.get("SELECT * FROM skus WHERE id = ?", [id]);
}

export function visibleCrossReferences(
  db: SqliteDb,
  skuId: string,
  viewer: { role: Role; companyId: string | null },
) {
  const rows = db.all<{
    id: string;
    kind: string;
    company_id: string | null;
    part_number: string;
    label: string | null;
  }>("SELECT id, kind, company_id, part_number, label FROM part_cross_references WHERE sku_id = ? ORDER BY kind, part_number", [
    skuId,
  ]);
  return rows.filter((row) => {
    if (row.kind !== "customer") return true;
    if (viewer.role === "buyer") return row.company_id === viewer.companyId;
    return true;
  });
}

export function skuAttributes(db: SqliteDb, skuId: string) {
  return db.all(
    `SELECT d.code, d.label, d.data_type, d.unit, v.value_text, v.value_number_milli
     FROM sku_attribute_values v
     JOIN attribute_definitions d ON d.id = v.attribute_id
     WHERE v.sku_id = ?
     ORDER BY d.sort_order`,
    [skuId],
  );
}

export function skuDetail(
  db: SqliteDb,
  currency: string,
  skuId: string,
  viewer: { role: Role; companyId: string | null },
  priceCtx: { companyId: string | null; locationId?: string | null; date: string; qtyMilli: number },
) {
  const sku = getSku(db, skuId);
  if (!sku) throw new AppError(404, "not_found", "SKU not found.");
  if (viewer.role === "buyer" && sku.status !== "active") throw new AppError(404, "not_found", "SKU not found.");
  const uoms = listSkuUoms(db, skuId);
  const prices = priceCtx.companyId
    ? uoms.map((uom) => ({
        uomCode: uom.uom_code,
        resolution: resolvePrice(db, currency, {
          companyId: priceCtx.companyId!,
          locationId: priceCtx.locationId,
          skuId,
          uomCode: uom.uom_code,
          qtyMilli: priceCtx.qtyMilli,
          date: priceCtx.date,
        }),
      }))
    : [];
  return {
    sku,
    uoms,
    attributes: skuAttributes(db, skuId),
    crossReferences: visibleCrossReferences(db, skuId, viewer),
    documents: listSkuDocuments(db, skuId),
    prices,
  };
}

export function createSku(
  db: SqliteDb,
  clock: Clock,
  input: {
    sku: string;
    name: string;
    description: string;
    categoryId?: string | null;
    manufacturerName: string;
    manufacturerPartNumber: string;
    baseUomCode: string;
    defaultSellUomCode: string;
    status?: "active" | "discontinued";
  },
  actorUserId: string | null,
) {
  const id = newId();
  const now = isoNow(clock);
  try {
    db.run(
      `INSERT INTO skus (id, sku, name, description, category_id, manufacturer_name, manufacturer_part_number, base_uom_code, default_sell_uom_code, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.sku.trim().toUpperCase(),
        input.name.trim(),
        input.description.trim(),
        input.categoryId ?? null,
        input.manufacturerName.trim(),
        input.manufacturerPartNumber.trim(),
        input.baseUomCode,
        input.defaultSellUomCode,
        input.status ?? "active",
        now,
        now,
      ],
    );
  } catch {
    throw new AppError(409, "duplicate_sku", "SKU already exists.");
  }
  writeAudit(db, clock, {
    actorUserId,
    action: "sku.create",
    targetType: "sku",
    targetId: id,
    summary: `Created SKU ${input.sku}`,
  });
  return getSku(db, id);
}

export function updateSku(db: SqliteDb, clock: Clock, id: string, input: Record<string, unknown>, actorUserId: string | null) {
  const existing = getSku(db, id);
  if (!existing) throw new AppError(404, "not_found", "SKU not found.");
  db.run(
    `UPDATE skus SET sku = ?, name = ?, description = ?, category_id = ?, manufacturer_name = ?, manufacturer_part_number = ?, base_uom_code = ?, default_sell_uom_code = ?, status = ?, updated_at = ? WHERE id = ?`,
    [
      String(input.sku ?? existing.sku).toUpperCase(),
      String(input.name ?? existing.name),
      String(input.description ?? existing.description),
      (input.categoryId as string | null | undefined) ?? (existing.category_id as string | null),
      String(input.manufacturerName ?? existing.manufacturer_name),
      String(input.manufacturerPartNumber ?? existing.manufacturer_part_number),
      String(input.baseUomCode ?? existing.base_uom_code),
      String(input.defaultSellUomCode ?? existing.default_sell_uom_code),
      String(input.status ?? existing.status),
      isoNow(clock),
      id,
    ],
  );
  writeAudit(db, clock, {
    actorUserId,
    action: "sku.update",
    targetType: "sku",
    targetId: id,
    summary: "Updated SKU",
  });
  return getSku(db, id);
}

export function upsertSkuUom(
  db: SqliteDb,
  clock: Clock,
  skuId: string,
  input: {
    uomCode: string;
    factorToBaseMilli: number;
    sellable: boolean;
    minQtyMilli: number;
    qtyIncrementMilli: number;
  },
  actorUserId: string | null,
) {
  if (!getSku(db, skuId)) throw new AppError(404, "not_found", "SKU not found.");
  const factorToBaseMilli = requirePositiveInteger(input.factorToBaseMilli, "invalid_uom", "UOM factor must be a positive integer in thousandths.");
  const minQtyMilli = requirePositiveInteger(input.minQtyMilli, "invalid_quantity", "Minimum quantity must be a positive integer in thousandths.");
  const qtyIncrementMilli = requirePositiveInteger(input.qtyIncrementMilli, "invalid_quantity", "Quantity increment must be a positive integer in thousandths.");
  db.run(
    `INSERT INTO sku_uoms (sku_id, uom_code, factor_to_base_milli, sellable, min_qty_milli, qty_increment_milli)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(sku_id, uom_code) DO UPDATE SET
       factor_to_base_milli = excluded.factor_to_base_milli,
       sellable = excluded.sellable,
       min_qty_milli = excluded.min_qty_milli,
       qty_increment_milli = excluded.qty_increment_milli`,
    [
      skuId,
      input.uomCode,
      factorToBaseMilli,
      input.sellable ? 1 : 0,
      minQtyMilli,
      qtyIncrementMilli,
    ],
  );
  writeAudit(db, clock, {
    actorUserId,
    action: "sku.uom",
    targetType: "sku",
    targetId: skuId,
    summary: `Upserted UOM ${input.uomCode}`,
  });
  return listSkuUoms(db, skuId);
}

export function setSkuAttribute(
  db: SqliteDb,
  clock: Clock,
  skuId: string,
  attributeId: string,
  valueText: string | null,
  valueNumberMilli: number | null,
  actorUserId: string | null,
) {
  const numberMilli = valueNumberMilli === null ? null : requireSafeInteger(valueNumberMilli, "invalid_integer", "Numeric attribute values must be integers in thousandths.");
  db.run(
    `INSERT INTO sku_attribute_values (sku_id, attribute_id, value_text, value_number_milli)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(sku_id, attribute_id) DO UPDATE SET value_text = excluded.value_text, value_number_milli = excluded.value_number_milli`,
    [skuId, attributeId, valueText, numberMilli],
  );
  writeAudit(db, clock, {
    actorUserId,
    action: "sku.attribute",
    targetType: "sku",
    targetId: skuId,
    summary: "Set SKU attribute",
  });
  return skuAttributes(db, skuId);
}

export function addCrossReference(
  db: SqliteDb,
  clock: Clock,
  input: {
    skuId: string;
    kind: "manufacturer" | "distributor" | "customer";
    companyId?: string | null;
    partNumber: string;
    label?: string | null;
  },
  actorUserId: string | null,
) {
  if (input.kind === "customer" && !input.companyId) {
    throw new AppError(400, "company_required", "Customer cross-references require a company.");
  }
  if (input.kind !== "customer" && input.companyId) {
    throw new AppError(400, "company_not_allowed", "Only customer cross-references are company-scoped.");
  }
  const id = newId();
  try {
    db.run(
      `INSERT INTO part_cross_references (id, sku_id, kind, company_id, part_number, part_number_normalized, label)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.skuId,
        input.kind,
        input.companyId ?? null,
        input.partNumber.trim(),
        normalizePartNumber(input.partNumber),
        input.label ?? null,
      ],
    );
  } catch {
    throw new AppError(409, "duplicate_cross_reference", "Cross-reference already exists.");
  }
  writeAudit(db, clock, {
    actorUserId,
    action: "sku.cross_reference",
    targetType: "sku",
    targetId: input.skuId,
    summary: "Added cross-reference",
  });
  return db.get("SELECT * FROM part_cross_references WHERE id = ?", [id]);
}

export function listCategories(db: SqliteDb) {
  return db.all("SELECT * FROM categories ORDER BY name");
}

export function createCategory(db: SqliteDb, clock: Clock, name: string, parentId: string | null, actorUserId: string | null) {
  const id = newId();
  db.run("INSERT INTO categories (id, name, parent_id) VALUES (?, ?, ?)", [id, name.trim(), parentId]);
  writeAudit(db, clock, {
    actorUserId,
    action: "category.create",
    targetType: "category",
    targetId: id,
    summary: `Created category ${name}`,
  });
  return db.get("SELECT * FROM categories WHERE id = ?", [id]);
}

export function listAttributes(db: SqliteDb) {
  return db.all("SELECT * FROM attribute_definitions ORDER BY sort_order");
}

export function createAttribute(
  db: SqliteDb,
  clock: Clock,
  input: {
    code: string;
    label: string;
    dataType: "text" | "number" | "enum";
    unit?: string | null;
    filterable: boolean;
    sortOrder: number;
    options?: string[];
  },
  actorUserId: string | null,
) {
  const id = newId();
  db.run(
    "INSERT INTO attribute_definitions (id, code, label, data_type, unit, filterable, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, input.code.trim(), input.label.trim(), input.dataType, input.unit ?? null, input.filterable ? 1 : 0, input.sortOrder],
  );
  for (const [index, value] of (input.options ?? []).entries()) {
    db.run("INSERT INTO attribute_options (attribute_id, value, sort_order) VALUES (?, ?, ?)", [id, value, index + 1]);
  }
  writeAudit(db, clock, {
    actorUserId,
    action: "attribute.create",
    targetType: "attribute",
    targetId: id,
    summary: `Created attribute ${input.code}`,
  });
  return db.get("SELECT * FROM attribute_definitions WHERE id = ?", [id]);
}
