import { normalizePartNumber } from "../../crypto.js";
import type { SqliteDb, SqlValue } from "../../db/sqlite.js";
import type { Role } from "../../platform/types.js";

export type SearchViewer = {
  role: Role;
  companyId: string | null;
};

export type SearchFilters = {
  q?: string;
  category?: string;
  equals: Record<string, string[]>;
  ranges: Record<string, { min?: number; max?: number }>;
};

export type SearchInput = SearchFilters & {
  limit: number;
  offset: number;
};

export type SearchOptions = {
  omitMatchedIds?: boolean;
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

type AttrDef = {
  id: string;
  code: string;
  data_type: string;
};

type FacetRow = {
  code: string;
  label: string;
  data_type: string;
  unit: string | null;
  value: string | null;
  count: number | null;
};

type MatchedQuery = {
  sql: string;
  params: SqlValue[];
};

const DISPLAY_VALUE_SQL = `CASE
  WHEN d.data_type = 'number' AND v.value_number_milli IS NOT NULL
    THEN foundry_number_display(v.value_number_milli)
  ELSE COALESCE(v.value_text, '')
END`;

function hideDiscontinued(viewer: SearchViewer): boolean {
  return viewer.role === "buyer";
}

function requestedCodes(input: SearchFilters): string[] {
  const codes = new Set<string>();
  for (const [code, values] of Object.entries(input.equals)) {
    if (values.length > 0) codes.add(code);
  }
  for (const code of Object.keys(input.ranges)) codes.add(code);
  return [...codes];
}

function loadAttributeDefs(db: SqliteDb, codes: string[]): Map<string, AttrDef> {
  const defs = new Map<string, AttrDef>();
  if (codes.length === 0) return defs;
  const rows = db.all<AttrDef>(
    `SELECT id, code, data_type FROM attribute_definitions WHERE code IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(codes)],
  );
  for (const row of rows) defs.set(String(row.code), row);
  return defs;
}

function visibleXrefSql(): string {
  return `(? = 0 OR x.kind != 'customer' OR x.company_id IS ?)`;
}

function rankClause(viewer: SearchViewer, q: string): { sql: string; params: SqlValue[] } {
  if (!q) return { sql: "50", params: [] };
  const needle = q.trim().toLowerCase();
  const normalized = normalizePartNumber(q);
  const isBuyer = viewer.role === "buyer" ? 1 : 0;
  const companyId = viewer.companyId;
  const xrefVisible = visibleXrefSql();
  const sql = `CASE
    WHEN foundry_normalize_part_number(s.sku) = ?
      OR foundry_normalize_part_number(s.manufacturer_part_number) = ?
      OR EXISTS (
        SELECT 1 FROM part_cross_references x
        WHERE x.sku_id = s.id
          AND ${xrefVisible}
          AND x.part_number_normalized = ?
      )
      THEN 1
    WHEN ? != '' AND (
      foundry_starts_with(foundry_normalize_part_number(s.sku), ?)
      OR EXISTS (
        SELECT 1 FROM part_cross_references x
        WHERE x.sku_id = s.id
          AND ${xrefVisible}
          AND foundry_starts_with(x.part_number_normalized, ?)
      )
    )
      THEN 2
    WHEN foundry_includes(
      foundry_lower(s.sku || ' ' || s.name || ' ' || s.description || ' ' || s.manufacturer_name || ' ' || s.manufacturer_part_number),
      ?
    )
      OR EXISTS (
        SELECT 1 FROM part_cross_references x
        WHERE x.sku_id = s.id
          AND ${xrefVisible}
          AND foundry_includes(foundry_lower(x.part_number_normalized), foundry_lower(?))
      )
      THEN 3
    ELSE NULL
  END`;
  return {
    sql,
    params: [
      normalized,
      normalized,
      isBuyer,
      companyId,
      normalized,
      normalized,
      normalized,
      isBuyer,
      companyId,
      normalized,
      needle,
      isBuyer,
      companyId,
      normalized,
    ],
  };
}

function attributeSql(
  input: SearchFilters,
  defs: Map<string, AttrDef>,
): { sql: string; params: SqlValue[] } {
  const clauses: string[] = [];
  const params: SqlValue[] = [];
  for (const [code, values] of Object.entries(input.equals)) {
    if (values.length === 0) continue;
    const def = defs.get(code);
    if (!def) {
      clauses.push("0");
      continue;
    }
    clauses.push(`EXISTS (
      SELECT 1
      FROM sku_attribute_values v
      JOIN attribute_definitions d ON d.id = v.attribute_id
      WHERE v.sku_id = s.id
        AND d.id = ?
        AND EXISTS (
          SELECT 1 FROM json_each(?) AS f
          WHERE foundry_lower(${DISPLAY_VALUE_SQL}) = foundry_lower(f.value)
             OR v.value_text = f.value
        )
    )`);
    params.push(def.id, JSON.stringify(values));
  }
  for (const [code, range] of Object.entries(input.ranges)) {
    const def = defs.get(code);
    if (!def) {
      clauses.push("0");
      continue;
    }
    const min = range.min === undefined ? null : range.min;
    const max = range.max === undefined ? null : range.max;
    clauses.push(`EXISTS (
      SELECT 1
      FROM sku_attribute_values v
      WHERE v.sku_id = s.id
        AND v.attribute_id = ?
        AND v.value_number_milli IS NOT NULL
        AND (? IS NULL OR v.value_number_milli >= ?)
        AND (? IS NULL OR v.value_number_milli <= ?)
    )`);
    params.push(def.id, min, min, max, max);
  }
  return { sql: clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "", params };
}

function matchedQuery(db: SqliteDb, viewer: SearchViewer, input: SearchFilters): MatchedQuery {
  const defs = loadAttributeDefs(db, requestedCodes(input));
  const rank = rankClause(viewer, input.q ?? "");
  const attributes = attributeSql(input, defs);
  const params: SqlValue[] = [...rank.params];
  const where: string[] = [];
  if (hideDiscontinued(viewer)) where.push("s.status = 'active'");
  const category = input.category;
  if (typeof category === "string" && category !== "") {
    where.push("s.category_id = ?");
    params.push(category);
  }
  const whereSql = where.length > 0 ? where.join(" AND ") : "1";
  params.push(...attributes.params);
  const sql = `SELECT s.id AS id, s.sku AS sku, s.rowid AS sku_rowid, ${rank.sql} AS rank
    FROM skus s
    WHERE ${whereSql}${attributes.sql}`;
  return {
    sql: `SELECT id, sku, sku_rowid, rank FROM (${sql}) matched_rows WHERE rank IS NOT NULL`,
    params,
  };
}

function orderedIdsSql(matched: MatchedQuery): MatchedQuery {
  return {
    sql: `SELECT foundry_catalog_ordered_ids(id, sku, rank, sku_rowid) AS ids FROM (${matched.sql})`,
    params: matched.params,
  };
}

function canBindPage(limit: number, offset: number): boolean {
  return Number.isSafeInteger(limit) && Number.isSafeInteger(offset) && limit >= 0 && offset >= 0;
}

export function searchSkus(
  db: SqliteDb,
  viewer: SearchViewer,
  input: SearchInput,
  options: SearchOptions = {},
) {
  const matched = matchedQuery(db, viewer, input);
  const totalRow = db.get<{ total: number }>(`SELECT COUNT(*) AS total FROM (${matched.sql})`, matched.params);
  const total = Number(totalRow?.total ?? 0);
  const omitMatchedIds = options.omitMatchedIds === true;
  let matchedIds: string[] = [];
  if (!omitMatchedIds) {
    const ordered = orderedIdsSql(matched);
    const row = db.get<{ ids: string }>(ordered.sql, ordered.params);
    matchedIds = JSON.parse(String(row?.ids ?? "[]")) as string[];
  }
  if (!canBindPage(input.limit, input.offset) || input.offset >= total) {
    return { items: [] as SkuRow[], total, matchedIds: omitMatchedIds ? [] : matchedIds };
  }
  const ordered = orderedIdsSql(matched);
  const items = db.all<SkuRow>(
    `SELECT s.*
     FROM (${ordered.sql}) AS ordered_ids
     JOIN json_each(ordered_ids.ids) AS j
     JOIN skus s ON s.id = j.value
     ORDER BY CAST(j.key AS INTEGER)
     LIMIT ? OFFSET ?`,
    [...ordered.params, input.limit, input.offset],
  );
  return { items, total, matchedIds: omitMatchedIds ? [] : matchedIds };
}

export function searchCatalogFacets(db: SqliteDb, viewer: SearchViewer, input: SearchFilters) {
  const matched = matchedQuery(db, viewer, input);
  const ordered = orderedIdsSql(matched);
  const rows = db.all<FacetRow>(
    `WITH ordered AS (
       SELECT CAST(j.key AS INTEGER) AS position, j.value AS sku_id
       FROM (${ordered.sql}) AS ordered_ids
       JOIN json_each(ordered_ids.ids) AS j
     ),
     valued AS (
       SELECT
         d.id AS attribute_id,
         ${DISPLAY_VALUE_SQL} AS display_value,
         o.position AS position
       FROM ordered o
       JOIN sku_attribute_values v ON v.sku_id = o.sku_id
       JOIN attribute_definitions d ON d.id = v.attribute_id
       WHERE d.filterable = 1
     ),
     grouped AS (
       SELECT attribute_id, display_value, COUNT(*) AS cnt, MIN(position) AS first_pos
       FROM valued
       WHERE display_value != ''
       GROUP BY attribute_id, display_value
     )
     SELECT
       d.code AS code,
       d.label AS label,
       d.data_type AS data_type,
       d.unit AS unit,
       g.display_value AS value,
       g.cnt AS count
     FROM attribute_definitions d
     LEFT JOIN grouped g ON g.attribute_id = d.id
     WHERE d.filterable = 1
     ORDER BY d.sort_order ASC, g.first_pos ASC`,
    ordered.params,
  );
  const facets: {
    code: string;
    label: string;
    dataType: string;
    unit: string | null;
    values: { value: string; count: number }[];
  }[] = [];
  const indexByCode = new Map<string, number>();
  for (const row of rows) {
    const code = String(row.code);
    let index = indexByCode.get(code);
    if (index === undefined) {
      index = facets.length;
      indexByCode.set(code, index);
      facets.push({
        code,
        label: String(row.label),
        dataType: String(row.data_type),
        unit: row.unit == null ? null : String(row.unit),
        values: [],
      });
    }
    if (row.value != null && row.value !== "") {
      facets[index]!.values.push({ value: String(row.value), count: Number(row.count ?? 0) });
    }
  }
  return facets;
}
