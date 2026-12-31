import { isoNow, type Clock } from "../../clock.js";
import type { SqliteDb } from "../../db/sqlite.js";
import { AppError } from "../../errors.js";
import { newId } from "../../ids.js";
import { requireNonNegativeInteger, requirePositiveInteger } from "../../integers.js";
import { writeAudit } from "../audit/service.js";

export type PriceResolution =
  | {
      unitPriceMinor: number;
      currency: string;
      source: "contract" | "quantity_break" | "list";
      priceListId: string;
      tierMinQty: number;
    }
  | { source: "price_unavailable" };

type PriceListRow = {
  id: string;
  kind: string;
  company_id: string | null;
  location_id: string | null;
  effective_from: string;
  effective_to: string | null;
  status: string;
};

function dateCovered(list: PriceListRow, date: string): boolean {
  if (list.effective_from > date) return false;
  if (list.effective_to && list.effective_to < date) return false;
  return true;
}

function pickItem(
  db: SqliteDb,
  lists: PriceListRow[],
  skuId: string,
  uomCode: string,
  qtyMilli: number,
  requireExactMin?: number,
): { unitPriceMinor: number; priceListId: string; tierMinQty: number } | null {
  type Candidate = {
    unitPriceMinor: number;
    priceListId: string;
    tierMinQty: number;
    effectiveFrom: string;
  };
  const candidates: Candidate[] = [];
  for (const list of lists) {
    const items = db.all<{ min_qty_milli: number; unit_price_minor: number }>(
      "SELECT min_qty_milli, unit_price_minor FROM price_list_items WHERE price_list_id = ? AND sku_id = ? AND uom_code = ?",
      [list.id, skuId, uomCode],
    );
    for (const item of items) {
      if (requireExactMin !== undefined && item.min_qty_milli !== requireExactMin) continue;
      if (item.min_qty_milli > qtyMilli) continue;
      candidates.push({
        unitPriceMinor: item.unit_price_minor,
        priceListId: list.id,
        tierMinQty: item.min_qty_milli,
        effectiveFrom: list.effective_from,
      });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (b.tierMinQty !== a.tierMinQty) return b.tierMinQty - a.tierMinQty;
    if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? 1 : -1;
    return a.priceListId < b.priceListId ? -1 : 1;
  });
  const best = candidates[0]!;
  return { unitPriceMinor: best.unitPriceMinor, priceListId: best.priceListId, tierMinQty: best.tierMinQty };
}

export function resolvePrice(
  db: SqliteDb,
  currency: string,
  input: { companyId: string; locationId?: string | null; skuId: string; uomCode: string; qtyMilli: number; date: string },
): PriceResolution {
  const sku = db.get<{ status: string }>("SELECT status FROM skus WHERE id = ?", [input.skuId]);
  if (!sku || sku.status !== "active") return { source: "price_unavailable" };

  const lists = db.all<PriceListRow>(
    "SELECT id, kind, company_id, location_id, effective_from, effective_to, status FROM price_lists WHERE status = 'active'",
  ).filter((list) => dateCovered(list, input.date));

  const locationContracts = lists.filter(
    (list) =>
      list.kind === "contract" &&
      list.company_id === input.companyId &&
      input.locationId &&
      list.location_id === input.locationId,
  );
  const companyContracts = lists.filter(
    (list) => list.kind === "contract" && list.company_id === input.companyId && !list.location_id,
  );

  const locationHit = pickItem(db, locationContracts, input.skuId, input.uomCode, input.qtyMilli);
  if (locationHit) {
    return { ...locationHit, currency, source: "contract" };
  }
  const companyHit = pickItem(db, companyContracts, input.skuId, input.uomCode, input.qtyMilli);
  if (companyHit) {
    return { ...companyHit, currency, source: "contract" };
  }

  const breaks = lists.filter((list) => list.kind === "break");
  const breakHit = pickItem(db, breaks, input.skuId, input.uomCode, input.qtyMilli);
  if (breakHit) {
    return { ...breakHit, currency, source: "quantity_break" };
  }

  const listPrices = lists.filter((list) => list.kind === "list");
  const listHit = pickItem(db, listPrices, input.skuId, input.uomCode, input.qtyMilli, 1000);
  if (listHit) {
    return { ...listHit, currency, source: "list" };
  }
  return { source: "price_unavailable" };
}

function rangesOverlap(aFrom: string, aTo: string | null, bFrom: string, bTo: string | null): boolean {
  const aEnd = aTo ?? "9999-12-31";
  const bEnd = bTo ?? "9999-12-31";
  return aFrom <= bEnd && bFrom <= aEnd;
}

export function assertNoPriceOverlap(
  db: SqliteDb,
  list: {
    id?: string;
    kind: string;
    companyId: string | null;
    locationId: string | null;
    effectiveFrom: string;
    effectiveTo: string | null;
    status: string;
  },
  items: { skuId: string; uomCode: string; minQtyMilli: number }[],
): void {
  if (list.status !== "active") return;
  const others = db.all<PriceListRow>(
    "SELECT id, kind, company_id, location_id, effective_from, effective_to, status FROM price_lists WHERE status = 'active'",
  ).filter((row) => row.id !== list.id);

  if (list.kind === "list") {
    for (const other of others) {
      if (other.kind !== "list") continue;
      if (rangesOverlap(list.effectiveFrom, list.effectiveTo, other.effective_from, other.effective_to)) {
        throw new AppError(409, "price_overlap", "Only one active list price list may cover a given date.");
      }
    }
  }

  if (list.kind === "break") {
    for (const other of others) {
      if (other.kind !== "break") continue;
      if (!rangesOverlap(list.effectiveFrom, list.effectiveTo, other.effective_from, other.effective_to)) continue;
      const otherItems = db.all<{ sku_id: string; uom_code: string; min_qty_milli: number }>(
        "SELECT sku_id, uom_code, min_qty_milli FROM price_list_items WHERE price_list_id = ?",
        [other.id],
      );
      for (const item of items) {
        const hit = otherItems.find(
          (row) => row.sku_id === item.skuId && row.uom_code === item.uomCode && row.min_qty_milli === item.minQtyMilli,
        );
        if (hit) {
          throw new AppError(409, "price_overlap", "Overlapping quantity-break price for the same SKU, UOM, and tier.");
        }
      }
    }
    return;
  }

  if (list.kind !== "contract") return;
  for (const other of others) {
    if (other.kind !== "contract") continue;
    if (other.company_id !== list.companyId) continue;
    if ((other.location_id ?? null) !== (list.locationId ?? null)) continue;
    if (!rangesOverlap(list.effectiveFrom, list.effectiveTo, other.effective_from, other.effective_to)) continue;
    const otherItems = db.all<{ sku_id: string; uom_code: string; min_qty_milli: number }>(
      "SELECT sku_id, uom_code, min_qty_milli FROM price_list_items WHERE price_list_id = ?",
      [other.id],
    );
    for (const item of items) {
      const hit = otherItems.find(
        (row) => row.sku_id === item.skuId && row.uom_code === item.uomCode && row.min_qty_milli === item.minQtyMilli,
      );
      if (hit) {
        throw new AppError(409, "price_overlap", "Overlapping contract price for the same company, location, SKU, UOM, and tier.");
      }
    }
  }
}

export function listPriceLists(db: SqliteDb, limit: number, offset: number) {
  const total = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM price_lists")?.n ?? 0);
  const items = db.all("SELECT * FROM price_lists ORDER BY name LIMIT ? OFFSET ?", [limit, offset]);
  return { items, total, limit, offset };
}

export function getPriceList(db: SqliteDb, id: string) {
  return db.get("SELECT * FROM price_lists WHERE id = ?", [id]);
}

export function createPriceList(
  db: SqliteDb,
  clock: Clock,
  input: {
    name: string;
    kind: "list" | "break" | "contract";
    companyId?: string | null;
    locationId?: string | null;
    effectiveFrom: string;
    effectiveTo?: string | null;
    status?: "active" | "inactive";
  },
  actorUserId: string | null,
) {
  if (input.kind === "contract" && !input.companyId) {
    throw new AppError(400, "company_required", "Contract price lists require a company.");
  }
  if (input.kind !== "contract" && (input.companyId || input.locationId)) {
    throw new AppError(400, "invalid_scope", "Only contract price lists may be scoped to a company or location.");
  }
  if (input.locationId) {
    const loc = db.get<{ company_id: string }>("SELECT company_id FROM company_locations WHERE id = ?", [input.locationId]);
    if (!loc || loc.company_id !== input.companyId) {
      throw new AppError(400, "invalid_location", "Location must belong to the contract company.");
    }
  }
  const status = input.status ?? "active";
  assertNoPriceOverlap(
    db,
    {
      kind: input.kind,
      companyId: input.companyId ?? null,
      locationId: input.locationId ?? null,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo ?? null,
      status,
    },
    [],
  );
  const id = newId();
  const now = isoNow(clock);
  db.run(
    `INSERT INTO price_lists (id, name, kind, company_id, location_id, effective_from, effective_to, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name.trim(),
      input.kind,
      input.companyId ?? null,
      input.locationId ?? null,
      input.effectiveFrom,
      input.effectiveTo ?? null,
      status,
      now,
      now,
    ],
  );
  writeAudit(db, clock, {
    actorUserId,
    action: "price_list.create",
    targetType: "price_list",
    targetId: id,
    summary: `Created ${input.kind} price list`,
  });
  return getPriceList(db, id);
}

export function updatePriceList(
  db: SqliteDb,
  clock: Clock,
  id: string,
  input: Record<string, unknown>,
  actorUserId: string | null,
) {
  const existing = getPriceList(db, id);
  if (!existing) throw new AppError(404, "not_found", "Price list not found.");
  const next = {
    id,
    kind: String(input.kind ?? existing.kind),
    companyId: (input.companyId as string | null | undefined) ?? (existing.company_id as string | null),
    locationId: (input.locationId as string | null | undefined) ?? (existing.location_id as string | null),
    effectiveFrom: String(input.effectiveFrom ?? existing.effective_from),
    effectiveTo: (input.effectiveTo as string | null | undefined) ?? (existing.effective_to as string | null),
    status: String(input.status ?? existing.status),
  };
  const items = db.all<{ sku_id: string; uom_code: string; min_qty_milli: number }>(
    "SELECT sku_id, uom_code, min_qty_milli FROM price_list_items WHERE price_list_id = ?",
    [id],
  ).map((row) => ({ skuId: row.sku_id, uomCode: row.uom_code, minQtyMilli: row.min_qty_milli }));
  assertNoPriceOverlap(db, next, items);
  db.run(
    `UPDATE price_lists SET name = ?, kind = ?, company_id = ?, location_id = ?, effective_from = ?, effective_to = ?, status = ?, updated_at = ? WHERE id = ?`,
    [
      String(input.name ?? existing.name),
      next.kind,
      next.companyId,
      next.locationId,
      next.effectiveFrom,
      next.effectiveTo,
      next.status,
      isoNow(clock),
      id,
    ],
  );
  writeAudit(db, clock, {
    actorUserId,
    action: "price_list.update",
    targetType: "price_list",
    targetId: id,
    summary: "Updated price list",
  });
  return getPriceList(db, id);
}

export function listPriceListItems(db: SqliteDb, priceListId: string) {
  return db.all("SELECT * FROM price_list_items WHERE price_list_id = ? ORDER BY sku_id, uom_code, min_qty_milli", [
    priceListId,
  ]);
}

export function upsertPriceListItem(
  db: SqliteDb,
  clock: Clock,
  priceListId: string,
  input: { skuId: string; uomCode: string; minQtyMilli: number; unitPriceMinor: number },
  actorUserId: string | null,
) {
  const list = getPriceList(db, priceListId);
  if (!list) throw new AppError(404, "not_found", "Price list not found.");
  const minQtyMilli = requirePositiveInteger(input.minQtyMilli, "invalid_tier", "Minimum quantity must be an integer in thousandths.");
  const unitPriceMinor = requireNonNegativeInteger(input.unitPriceMinor, "invalid_price", "Price must be a non-negative integer in minor units.");
  if (minQtyMilli < 1000) throw new AppError(400, "invalid_tier", "Minimum quantity must be at least 1.");
  if (list.kind === "list" && minQtyMilli !== 1000) {
    throw new AppError(400, "invalid_tier", "List prices use minimum quantity 1.");
  }
  const existingItems = listPriceListItems(db, priceListId).map((row) => ({
    skuId: String(row.sku_id),
    uomCode: String(row.uom_code),
    minQtyMilli: Number(row.min_qty_milli),
  }));
  const nextItems = existingItems.filter(
    (item) => !(item.skuId === input.skuId && item.uomCode === input.uomCode && item.minQtyMilli === minQtyMilli),
  );
  nextItems.push({ skuId: input.skuId, uomCode: input.uomCode, minQtyMilli });
  assertNoPriceOverlap(
    db,
    {
      id: priceListId,
      kind: String(list.kind),
      companyId: (list.company_id as string | null) ?? null,
      locationId: (list.location_id as string | null) ?? null,
      effectiveFrom: String(list.effective_from),
      effectiveTo: (list.effective_to as string | null) ?? null,
      status: String(list.status),
    },
    nextItems,
  );
  const existing = db.get<{ id: string }>(
    "SELECT id FROM price_list_items WHERE price_list_id = ? AND sku_id = ? AND uom_code = ? AND min_qty_milli = ?",
    [priceListId, input.skuId, input.uomCode, minQtyMilli],
  );
  if (existing) {
    db.run("UPDATE price_list_items SET unit_price_minor = ? WHERE id = ?", [unitPriceMinor, existing.id]);
  } else {
    db.run(
      "INSERT INTO price_list_items (id, price_list_id, sku_id, uom_code, min_qty_milli, unit_price_minor) VALUES (?, ?, ?, ?, ?, ?)",
      [newId(), priceListId, input.skuId, input.uomCode, minQtyMilli, unitPriceMinor],
    );
  }
  writeAudit(db, clock, {
    actorUserId,
    action: "price_list.item",
    targetType: "price_list",
    targetId: priceListId,
    summary: "Upserted price list item",
  });
  return listPriceListItems(db, priceListId);
}
