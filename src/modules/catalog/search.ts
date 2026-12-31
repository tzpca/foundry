import { normalizePartNumber } from "../../crypto.js";
import type { SqliteDb } from "../../db/sqlite.js";
import type { Role } from "../../platform/types.js";

export type SearchViewer = {
  role: Role;
  companyId: string | null;
};

type SkuRow = {
  id: string;
  sku: string;
  name: string;
  description: string;
  category_id: string | null;
  manufacturer_name: string;
  manufacturer_part_number: string;
  base_uom_code: string;
  default_sell_uom_code: string;
  status: string;
};

function matchesQuery(db: SqliteDb, sku: SkuRow, q: string, viewer: SearchViewer): { rank: number } | null {
  if (!q) return { rank: 50 };
  const needle = q.trim().toLowerCase();
  const normalized = normalizePartNumber(q);
  if (normalizePartNumber(sku.sku) === normalized) return { rank: 1 };
  const refs = db.all<{ kind: string; company_id: string | null; part_number_normalized: string }>(
    "SELECT kind, company_id, part_number_normalized FROM part_cross_references WHERE sku_id = ?",
    [sku.id],
  );
  for (const ref of refs) {
    if (ref.kind === "customer" && viewer.role === "buyer" && ref.company_id !== viewer.companyId) continue;
    if (ref.part_number_normalized === normalized) return { rank: 1 };
  }
  if (normalizePartNumber(sku.manufacturer_part_number) === normalized) return { rank: 1 };
  if (normalizePartNumber(sku.sku).startsWith(normalized) && normalized.length > 0) return { rank: 2 };
  for (const ref of refs) {
    if (ref.kind === "customer" && viewer.role === "buyer" && ref.company_id !== viewer.companyId) continue;
    if (ref.part_number_normalized.startsWith(normalized) && normalized.length > 0) return { rank: 2 };
  }
  const hay = `${sku.sku} ${sku.name} ${sku.description} ${sku.manufacturer_name} ${sku.manufacturer_part_number}`.toLowerCase();
  if (hay.includes(needle)) return { rank: 3 };
  for (const ref of refs) {
    if (ref.kind === "customer" && viewer.role === "buyer" && ref.company_id !== viewer.companyId) continue;
    if (ref.part_number_normalized.toLowerCase().includes(normalized.toLowerCase())) return { rank: 3 };
  }
  return null;
}

function matchesAttributes(
  db: SqliteDb,
  skuId: string,
  equals: Record<string, string[]>,
  ranges: Record<string, { min?: number; max?: number }>,
): boolean {
  for (const [code, values] of Object.entries(equals)) {
    if (values.length === 0) continue;
    const def = db.get<{ id: string; data_type: string }>("SELECT id, data_type FROM attribute_definitions WHERE code = ?", [
      code,
    ]);
    if (!def) return false;
    const row = db.get<{ value_text: string | null; value_number_milli: number | null }>(
      "SELECT value_text, value_number_milli FROM sku_attribute_values WHERE sku_id = ? AND attribute_id = ?",
      [skuId, def.id],
    );
    if (!row) return false;
    const actual =
      def.data_type === "number" && row.value_number_milli !== null
        ? String(row.value_number_milli / 1000)
        : (row.value_text ?? "");
    const ok = values.some((value) => actual.toLowerCase() === value.toLowerCase() || row.value_text === value);
    if (!ok) return false;
  }
  for (const [code, range] of Object.entries(ranges)) {
    const def = db.get<{ id: string }>("SELECT id FROM attribute_definitions WHERE code = ?", [code]);
    if (!def) return false;
    const row = db.get<{ value_number_milli: number | null }>(
      "SELECT value_number_milli FROM sku_attribute_values WHERE sku_id = ? AND attribute_id = ?",
      [skuId, def.id],
    );
    if (!row || row.value_number_milli === null) return false;
    if (range.min !== undefined && row.value_number_milli < range.min) return false;
    if (range.max !== undefined && row.value_number_milli > range.max) return false;
  }
  return true;
}

export function searchSkus(
  db: SqliteDb,
  viewer: SearchViewer,
  input: {
    q?: string;
    category?: string;
    equals: Record<string, string[]>;
    ranges: Record<string, { min?: number; max?: number }>;
    limit: number;
    offset: number;
  },
) {
  const hideDiscontinued = viewer.role === "buyer";
  const rows = db.all<SkuRow>(
    hideDiscontinued
      ? "SELECT * FROM skus WHERE status = 'active'"
      : "SELECT * FROM skus",
  );
  const matched: { sku: SkuRow; rank: number }[] = [];
  for (const sku of rows) {
    if (input.category && sku.category_id !== input.category) continue;
    const rank = matchesQuery(db, sku, input.q ?? "", viewer);
    if (!rank) continue;
    if (!matchesAttributes(db, sku.id, input.equals, input.ranges)) continue;
    matched.push({ sku, rank: rank.rank });
  }
  matched.sort((a, b) => a.rank - b.rank || a.sku.sku.localeCompare(b.sku.sku));
  const total = matched.length;
  const items = matched.slice(input.offset, input.offset + input.limit).map((row) => row.sku);
  return { items, total, matchedIds: matched.map((row) => row.sku.id) };
}

export function catalogFacets(db: SqliteDb, skuIds: string[]) {
  const defs = db.all<{
    id: string;
    code: string;
    label: string;
    data_type: string;
    unit: string | null;
  }>("SELECT id, code, label, data_type, unit FROM attribute_definitions WHERE filterable = 1 ORDER BY sort_order");
  return defs.map((def) => {
    const counts = new Map<string, number>();
    for (const skuId of skuIds) {
      const row = db.get<{ value_text: string | null; value_number_milli: number | null }>(
        "SELECT value_text, value_number_milli FROM sku_attribute_values WHERE sku_id = ? AND attribute_id = ?",
        [skuId, def.id],
      );
      if (!row) continue;
      const value =
        def.data_type === "number" && row.value_number_milli !== null
          ? String(row.value_number_milli / 1000)
          : (row.value_text ?? "");
      if (!value) continue;
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return {
      code: def.code,
      label: def.label,
      dataType: def.data_type,
      unit: def.unit,
      values: [...counts.entries()].map(([value, count]) => ({ value, count })),
    };
  });
}
