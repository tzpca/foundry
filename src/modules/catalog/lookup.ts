import { normalizePartNumber } from "../../crypto.js";
import type { SqliteDb } from "../../db/sqlite.js";
import type { Role } from "../../platform/types.js";

export type LookupHit = {
  skuId: string;
  sku: string;
  name: string;
  matchKind: "distributor_sku" | "distributor" | "manufacturer" | "customer";
};

export type LookupResult =
  | { status: "ok"; hit: LookupHit }
  | { status: "unknown_part_number" }
  | { status: "ambiguous_part_number"; candidates: LookupHit[] };

function visibleCustomer(role: Role, companyId: string | null, refCompanyId: string | null): boolean {
  if (role !== "buyer") return true;
  return Boolean(companyId && refCompanyId === companyId);
}

export function lookupPartNumber(
  db: SqliteDb,
  partNumber: string,
  viewer: { role: Role; companyId: string | null },
): LookupResult {
  const normalized = normalizePartNumber(partNumber);
  if (!normalized) return { status: "unknown_part_number" };

  const skuHits = db.all<{ id: string; sku: string; name: string }>("SELECT id, sku, name FROM skus").filter(
    (row) => normalizePartNumber(row.sku) === normalized,
  );
  if (skuHits.length === 1) {
    const row = skuHits[0]!;
    return { status: "ok", hit: { skuId: row.id, sku: row.sku, name: row.name, matchKind: "distributor_sku" } };
  }
  if (skuHits.length > 1) {
    return {
      status: "ambiguous_part_number",
      candidates: skuHits.map((row) => ({
        skuId: row.id,
        sku: row.sku,
        name: row.name,
        matchKind: "distributor_sku" as const,
      })),
    };
  }

  const tryKind = (kind: "distributor" | "manufacturer" | "customer"): LookupResult | null => {
    const refs = db.all<{ sku_id: string; company_id: string | null; sku: string; name: string }>(
      `SELECT x.sku_id, x.company_id, s.sku, s.name
       FROM part_cross_references x
       JOIN skus s ON s.id = x.sku_id
       WHERE x.kind = ? AND x.part_number_normalized = ?`,
      [kind, normalized],
    ).filter((row) => (kind === "customer" ? visibleCustomer(viewer.role, viewer.companyId, row.company_id) : true));
    const unique = new Map<string, LookupHit>();
    for (const row of refs) {
      unique.set(row.sku_id, { skuId: row.sku_id, sku: row.sku, name: row.name, matchKind: kind });
    }
    const hits = [...unique.values()];
    if (hits.length === 1) return { status: "ok", hit: hits[0]! };
    if (hits.length > 1) return { status: "ambiguous_part_number", candidates: hits };
    return null;
  };

  const dist = tryKind("distributor");
  if (dist) return dist;

  const mfrSku = db.all<{ id: string; sku: string; name: string; manufacturer_part_number: string }>(
    "SELECT id, sku, name, manufacturer_part_number FROM skus",
  ).filter((row) => normalizePartNumber(row.manufacturer_part_number) === normalized);
  const mfrRefs = tryKind("manufacturer");
  const mfrHits = new Map<string, LookupHit>();
  for (const row of mfrSku) {
    mfrHits.set(row.id, { skuId: row.id, sku: row.sku, name: row.name, matchKind: "manufacturer" });
  }
  if (mfrRefs?.status === "ok") mfrHits.set(mfrRefs.hit.skuId, mfrRefs.hit);
  if (mfrRefs?.status === "ambiguous_part_number") {
    for (const hit of mfrRefs.candidates) mfrHits.set(hit.skuId, hit);
  }
  if (mfrHits.size === 1) return { status: "ok", hit: [...mfrHits.values()][0]! };
  if (mfrHits.size > 1) return { status: "ambiguous_part_number", candidates: [...mfrHits.values()] };

  const customer = tryKind("customer");
  if (customer) return customer;
  return { status: "unknown_part_number" };
}
