import type { SqliteDb } from "../../db/sqlite.js";
import { AppError } from "../../errors.js";
import { parseQtyToMilli } from "../../qty.js";
import type { Role } from "../../platform/types.js";
import { getSku } from "../catalog/service.js";
import { lookupPartNumber } from "../catalog/lookup.js";
import { getSkuUom } from "../catalog/uom.js";
import { resolvePrice } from "../pricing/service.js";
import { addCartLine } from "./cart.js";
import type { Clock } from "../../clock.js";

export type QuickRow = { partNumber: string; quantity: string; uom?: string };

export type QuickPreviewRow = {
  index: number;
  partNumber: string;
  quantity: string;
  uom: string;
  status:
    | "ok"
    | "unknown_part_number"
    | "ambiguous_part_number"
    | "invalid_quantity"
    | "invalid_uom"
    | "quantity_rule"
    | "discontinued"
    | "price_unavailable";
  skuId?: string;
  sku?: string;
  name?: string;
  qtyMilli?: number;
  unitPriceMinor?: number;
  priceSource?: string;
  candidates?: { skuId: string; sku: string; name: string }[];
};

const MAX_ROWS = 200;
const MAX_BYTES = 1024 * 1024;

function splitLine(line: string): string[] {
  if (line.includes("\t")) return line.split("\t").map((part) => part.trim());
  if (line.includes(";")) return line.split(";").map((part) => part.trim());
  return line.split(",").map((part) => part.trim());
}

function looksLikeHeader(parts: string[]): boolean {
  const joined = parts.join(" ").toLowerCase();
  return joined.includes("part") && (joined.includes("qty") || joined.includes("quantity"));
}

export function parseQuickText(text: string): QuickRow[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const rows: QuickRow[] = [];
  lines.forEach((line, index) => {
    const parts = splitLine(line);
    if (index === 0 && looksLikeHeader(parts)) return;
    rows.push({ partNumber: parts[0] ?? "", quantity: parts[1] ?? "", uom: parts[2] || undefined });
  });
  return rows;
}

export function parseQuickCsv(text: string): QuickRow[] {
  return parseQuickText(text);
}

export function assertQuickLimits(rows: QuickRow[], byteSize: number): void {
  if (byteSize > MAX_BYTES) throw new AppError(400, "upload_too_large", "Upload exceeds 1 MiB.");
  if (rows.length > MAX_ROWS) throw new AppError(400, "too_many_rows", "Quick order is limited to 200 rows.");
}

export function previewQuickOrder(
  db: SqliteDb,
  currency: string,
  viewer: { role: Role; companyId: string | null },
  rows: QuickRow[],
  date: string,
  locationId?: string | null,
): QuickPreviewRow[] {
  return rows.map((row, index) => {
    const base: QuickPreviewRow = {
      index,
      partNumber: row.partNumber,
      quantity: row.quantity,
      uom: row.uom ?? "",
      status: "ok",
    };
    const qtyMilli = parseQtyToMilli(row.quantity);
    if (qtyMilli === null) return { ...base, status: "invalid_quantity" };
    const lookup = lookupPartNumber(db, row.partNumber, viewer);
    if (lookup.status === "unknown_part_number") return { ...base, status: "unknown_part_number" };
    if (lookup.status === "ambiguous_part_number") {
      return {
        ...base,
        status: "ambiguous_part_number",
        candidates: lookup.candidates.map((hit) => ({ skuId: hit.skuId, sku: hit.sku, name: hit.name })),
      };
    }
    const sku = getSku(db, lookup.hit.skuId)!;
    if (sku.status !== "active") return { ...base, status: "discontinued", skuId: String(sku.id), sku: String(sku.sku), name: String(sku.name) };
    const uomCode = (row.uom && row.uom.trim() ? row.uom.trim().toUpperCase() : String(sku.default_sell_uom_code));
    const uom = getSkuUom(db, String(sku.id), uomCode);
    if (!uom || !uom.sellable) return { ...base, status: "invalid_uom", skuId: String(sku.id), sku: String(sku.sku) };
    if (qtyMilli < uom.min_qty_milli || qtyMilli % uom.qty_increment_milli !== 0) {
      return { ...base, status: "quantity_rule", skuId: String(sku.id), sku: String(sku.sku), uom: uomCode, qtyMilli };
    }
    if (!viewer.companyId) return { ...base, status: "price_unavailable" };
    const price = resolvePrice(db, currency, {
      companyId: viewer.companyId,
      locationId,
      skuId: String(sku.id),
      uomCode,
      qtyMilli,
      date,
    });
    if (price.source === "price_unavailable") {
      return {
        ...base,
        status: "price_unavailable",
        skuId: String(sku.id),
        sku: String(sku.sku),
        name: String(sku.name),
        uom: uomCode,
        qtyMilli,
      };
    }
    return {
      ...base,
      status: "ok",
      skuId: String(sku.id),
      sku: String(sku.sku),
      name: String(sku.name),
      uom: uomCode,
      qtyMilli,
      unitPriceMinor: price.unitPriceMinor,
      priceSource: price.source,
    };
  });
}

export function addValidQuickRows(
  db: SqliteDb,
  clock: Clock,
  userId: string,
  preview: QuickPreviewRow[],
): number {
  let added = 0;
  for (const row of preview) {
    if (row.status !== "ok" || !row.skuId || !row.qtyMilli || !row.uom) continue;
    addCartLine(db, clock, userId, { skuId: row.skuId, uomCode: row.uom, qtyMilli: row.qtyMilli });
    added += 1;
  }
  return added;
}
