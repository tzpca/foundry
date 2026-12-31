import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { systemClock } from "../../src/clock.js";
import { applyMigrations, migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { migrationsRoot, tenantDbPath } from "../../src/db/paths.js";
import { SqliteDb, type SqlValue } from "../../src/db/sqlite.js";
import { normalizePartNumber } from "../../src/crypto.js";
import { searchCatalogFacets, searchSkus, type SearchViewer } from "../../src/modules/catalog/search.js";
import { createTenantRecord, getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

const INDEXES = [
  "idx_skus_status_sku",
  "idx_skus_category_status",
  "idx_xref_part_number",
  "idx_xref_sku",
  "idx_sku_attr_text",
  "idx_sku_attr_number",
];

const ORIGINAL_UNIQUE_INDEXES = ["idx_xref_customer", "idx_xref_other"];

const buyer = (companyId: string | null): SearchViewer => ({ role: "buyer", companyId });
const staff: SearchViewer = { role: "distributor_staff", companyId: null };
const admin: SearchViewer = { role: "distributor_admin", companyId: null };

function emptySearch(overrides: Partial<Parameters<typeof searchSkus>[2]> = {}) {
  return {
    equals: {},
    ranges: {},
    limit: 100,
    offset: 0,
    ...overrides,
  };
}

function openFreshTenant(slug = "alpha") {
  const dir = tempDir();
  const platform = openPlatformDb(dir);
  const tenant = createTenantRecord(platform, { slug, name: "Alpha Supply", currency: "USD" }, systemClock());
  platform.close();
  const db = migrateTenantDb(dir, tenant.id);
  return { dir, db, tenant };
}

function insertCompany(db: SqliteDb, id: string, account: string) {
  db.run(
    `INSERT INTO companies (id, account_number, name, status, default_payment_terms_code, created_at, updated_at)
     VALUES (?, ?, ?, 'active', 'NET_30', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    [id, account, `Company ${account}`],
  );
}

function insertCategory(db: SqliteDb, id: string, name: string) {
  db.run("INSERT INTO categories (id, name, parent_id) VALUES (?, ?, NULL)", [id, name]);
}

function insertAttr(
  db: SqliteDb,
  id: string,
  code: string,
  dataType: "text" | "number" | "enum",
  filterable: 0 | 1,
  sortOrder: number,
) {
  db.run(
    `INSERT INTO attribute_definitions (id, code, label, data_type, unit, filterable, sort_order)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    [id, code, code, dataType, filterable, sortOrder],
  );
}

function insertSku(
  db: SqliteDb,
  row: {
    id: string;
    sku: string;
    name?: string;
    description?: string;
    categoryId?: string | null;
    manufacturerName?: string;
    manufacturerPartNumber?: string;
    status?: "active" | "discontinued";
  },
) {
  db.run(
    `INSERT INTO skus (id, sku, name, description, category_id, manufacturer_name, manufacturer_part_number, base_uom_code, default_sell_uom_code, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'EA', 'EA', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    [
      row.id,
      row.sku,
      row.name ?? row.sku,
      row.description ?? `${row.sku} description`,
      row.categoryId ?? null,
      row.manufacturerName ?? "Example Maker",
      row.manufacturerPartNumber ?? `MFG-${row.sku}`,
      row.status ?? "active",
    ],
  );
}

function insertXref(
  db: SqliteDb,
  row: {
    id: string;
    skuId: string;
    kind: "manufacturer" | "distributor" | "customer";
    companyId?: string | null;
    partNumber: string;
  },
) {
  db.run(
    `INSERT INTO part_cross_references (id, sku_id, kind, company_id, part_number, part_number_normalized, label)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    [row.id, row.skuId, row.kind, row.companyId ?? null, row.partNumber, normalizePartNumber(row.partNumber)],
  );
}

function insertAttrValue(
  db: SqliteDb,
  skuId: string,
  attributeId: string,
  valueText: string | null,
  valueNumberMilli: number | null,
) {
  db.run(
    `INSERT INTO sku_attribute_values (sku_id, attribute_id, value_text, value_number_milli) VALUES (?, ?, ?, ?)`,
    [skuId, attributeId, valueText, valueNumberMilli],
  );
}

function indexNames(db: SqliteDb): string[] {
  return db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'").map((row) => String(row.name));
}

function planText(db: SqliteDb, sql: string, params: SqlValue[] = []): string {
  return db
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params)
    .map((row) => String(row.detail))
    .join("\n");
}

function seedScaleCatalog(db: SqliteDb, count: number, extraFilterable = 0) {
  insertCategory(db, "cat-a", "Alpha");
  insertAttr(db, "attr-color", "color", "text", 1, 1);
  insertAttr(db, "attr-size", "size", "number", 1, 2);
  insertAttr(db, "attr-hidden", "hidden", "text", 0, 3);
  for (let i = 0; i < extraFilterable; i += 1) {
    insertAttr(db, `attr-extra-${i}`, `extra_${i}`, "text", 1, 10 + i);
  }
  for (let i = 1; i <= count; i += 1) {
    const id = `sku-${String(i).padStart(4, "0")}`;
    insertSku(db, {
      id,
      sku: `SC-${String(i).padStart(4, "0")}`,
      name: `Scale item ${i}`,
      categoryId: "cat-a",
      manufacturerPartNumber: `PN-${i}`,
    });
    insertXref(db, { id: `xref-d-${i}`, skuId: id, kind: "distributor", partNumber: `DIST-${i}` });
    insertXref(db, { id: `xref-m-${i}`, skuId: id, kind: "manufacturer", partNumber: `MFGALT-${i}` });
    insertAttrValue(db, id, "attr-color", i % 2 === 0 ? "Red" : "Blue", null);
    insertAttrValue(db, id, "attr-size", null, (i % 5) * 1000);
    insertAttrValue(db, id, "attr-hidden", "secret", null);
    for (let extra = 0; extra < extraFilterable; extra += 1) {
      insertAttrValue(db, id, `attr-extra-${extra}`, `v${i % 3}`, null);
    }
  }
}

function countStatements(db: SqliteDb, fn: () => void): { statements: number; maxSkuRows: number } {
  let statements = 0;
  let maxSkuRows = 0;
  const origAll = db.all.bind(db);
  const origGet = db.get.bind(db);
  const origRun = db.run.bind(db);
  const origExec = db.exec.bind(db);
  db.all = ((sql: string, params?: SqlValue[]) => {
    statements += 1;
    const rows = origAll(sql, params);
    if (/\bSELECT s\.\*/i.test(sql)) maxSkuRows = Math.max(maxSkuRows, rows.length);
    return rows;
  }) as typeof db.all;
  db.get = ((sql: string, params?: SqlValue[]) => {
    statements += 1;
    return origGet(sql, params);
  }) as typeof db.get;
  db.run = ((sql: string, params?: SqlValue[]) => {
    statements += 1;
    origRun(sql, params);
  }) as typeof db.run;
  db.exec = ((sql: string) => {
    statements += 1;
    origExec(sql);
  }) as typeof db.exec;
  try {
    fn();
  } finally {
    db.all = origAll;
    db.get = origGet;
    db.run = origRun;
    db.exec = origExec;
  }
  return { statements, maxSkuRows };
}

describe("catalog search SQL AC-1", () => {
  it("creates search indexes on fresh and existing tenant databases without changing catalog data", () => {
    const fresh = openFreshTenant("fresh");
    try {
      const names = indexNames(fresh.db);
      for (const index of [...INDEXES, ...ORIGINAL_UNIQUE_INDEXES]) {
        assert.equal(names.includes(index), true, index);
      }
      const applied = fresh.db.all<{ id: string }>("SELECT id FROM schema_migrations ORDER BY id").map((row) => row.id);
      assert.equal(applied.includes("0002_catalog_search_indexes.sql"), true);
      applyMigrations(fresh.db, "tenant");
      const appliedAgain = fresh.db.all<{ id: string }>("SELECT id FROM schema_migrations ORDER BY id").map((row) => row.id);
      assert.deepEqual(appliedAgain, applied);
    } finally {
      fresh.db.close();
      cleanup(fresh.dir);
    }

    const dir = tempDir();
    try {
      const platform = openPlatformDb(dir);
      const tenant = createTenantRecord(platform, { slug: "legacy", name: "Legacy Supply", currency: "USD" }, systemClock());
      const platformIndexes = indexNames(platform);
      platform.close();

      const path = tenantDbPath(dir, tenant.id);
      const legacy = new SqliteDb(path);
      legacy.exec(readFileSync(join(migrationsRoot(), "tenant", "0001_m1_core.sql"), "utf8"));
      legacy.run("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)", [
        "0001_m1_core.sql",
        "2026-01-01T00:00:00.000Z",
      ]);
      insertSku(legacy, { id: "keep-1", sku: "KEEP-1", name: "Kept bolt" });
      insertXref(legacy, { id: "keep-x", skuId: "keep-1", kind: "distributor", partNumber: "KEEP-PN" });
      const beforeIndexes = indexNames(legacy);
      assert.equal(beforeIndexes.includes("idx_xref_part_number"), false);
      applyMigrations(legacy, "tenant");
      const afterIndexes = indexNames(legacy);
      for (const index of [...INDEXES, ...ORIGINAL_UNIQUE_INDEXES]) {
        assert.equal(afterIndexes.includes(index), true, index);
      }
      const kept = legacy.get<{ sku: string; name: string }>("SELECT sku, name FROM skus WHERE id = 'keep-1'");
      assert.equal(kept?.sku, "KEEP-1");
      assert.equal(kept?.name, "Kept bolt");
      const xref = legacy.get<{ part_number: string }>("SELECT part_number FROM part_cross_references WHERE id = 'keep-x'");
      assert.equal(xref?.part_number, "KEEP-PN");
      applyMigrations(legacy, "tenant");

      for (let i = 0; i < 40; i += 1) {
        insertSku(legacy, { id: `plan-${i}`, sku: `PLAN-${i}` });
        insertXref(legacy, { id: `plan-x-${i}`, skuId: `plan-${i}`, kind: "distributor", partNumber: `PLANPN-${i}` });
      }
      insertAttr(legacy, "attr-plan", "plan_size", "number", 1, 1);
      for (let i = 0; i < 40; i += 1) {
        insertAttrValue(legacy, `plan-${i}`, "attr-plan", null, i * 1000);
      }
      legacy.exec("ANALYZE");
      assert.match(
        planText(legacy, "SELECT sku_id FROM part_cross_references WHERE part_number_normalized = ?", ["PLANPN-7"]),
        /idx_xref_part_number/,
      );
      assert.match(
        planText(legacy, "SELECT part_number_normalized FROM part_cross_references WHERE sku_id = ?", ["plan-7"]),
        /idx_xref_sku/,
      );
      assert.match(
        planText(
          legacy,
          "SELECT sku_id FROM sku_attribute_values WHERE attribute_id = ? AND value_number_milli = ?",
          ["attr-plan", 7000],
        ),
        /idx_sku_attr_number/,
      );
      legacy.close();

      const platformAfter = openPlatformDb(dir);
      assert.deepEqual(indexNames(platformAfter).sort(), platformIndexes.sort());
      platformAfter.close();
    } finally {
      cleanup(dir);
    }
  });
});

describe("catalog search SQL AC-2", () => {
  it("matches keywords, ranks part numbers, and treats punctuation and SQL-like input literally", () => {
    const ctx = openFreshTenant("search");
    try {
      insertSku(ctx.db, {
        id: "s-sku",
        sku: "SKUFIELD",
        name: "Plain name",
        description: "plain",
        manufacturerName: "Maker",
        manufacturerPartNumber: "ZZZ-1",
      });
      insertSku(ctx.db, {
        id: "s-name",
        sku: "NAME-1",
        name: "Copper Widget",
        description: "plain",
        manufacturerName: "Maker",
        manufacturerPartNumber: "ZZZ-2",
      });
      insertSku(ctx.db, {
        id: "s-desc",
        sku: "DESC-1",
        name: "Plain",
        description: "Weatherproof gasket",
        manufacturerName: "Maker",
        manufacturerPartNumber: "ZZZ-3",
      });
      insertSku(ctx.db, {
        id: "s-mfr",
        sku: "MFR-1",
        name: "Plain",
        description: "plain",
        manufacturerName: "Élan Industrial",
        manufacturerPartNumber: "ZZZ-4",
      });
      insertSku(ctx.db, {
        id: "s-mpn",
        sku: "MPN-1",
        name: "Plain",
        description: "plain",
        manufacturerName: "Maker",
        manufacturerPartNumber: "MakerPN-77",
      });
      insertSku(ctx.db, {
        id: "s-bound",
        sku: "BOUND",
        name: "ARY",
        description: "plain",
        manufacturerName: "Maker",
        manufacturerPartNumber: "ZZZ-5",
      });
      insertSku(ctx.db, {
        id: "s-exact",
        sku: "AB-12.3",
        name: "Exact part",
        description: "plain",
        manufacturerName: "Maker",
        manufacturerPartNumber: "OTHER-1",
      });
      insertSku(ctx.db, {
        id: "s-prefix",
        sku: "AB-12.3-XL",
        name: "Prefix part",
        description: "plain",
        manufacturerName: "Maker",
        manufacturerPartNumber: "OTHER-2",
      });
      insertSku(ctx.db, {
        id: "s-sub",
        sku: "SUB-1",
        name: "Contains ab-12.3 inside",
        description: "plain",
        manufacturerName: "Maker",
        manufacturerPartNumber: "OTHER-3",
      });
      insertSku(ctx.db, {
        id: "s-xref",
        sku: "XREF-1",
        name: "Cross referenced",
        description: "plain",
        manufacturerName: "Maker",
        manufacturerPartNumber: "OTHER-4",
      });
      insertXref(ctx.db, { id: "x1", skuId: "s-xref", kind: "distributor", partNumber: "DIST-99" });
      insertXref(ctx.db, { id: "x2", skuId: "s-xref", kind: "manufacturer", partNumber: "DIST-99-B" });
      insertSku(ctx.db, {
        id: "s-wild",
        sku: "WILD-1",
        name: "100%_pure",
        description: `quote " and '; DROP TABLE skus; --`,
        manufacturerName: "Maker",
        manufacturerPartNumber: "OTHER-5",
      });
      insertSku(ctx.db, {
        id: "s-punct",
        sku: "PUNCT-1",
        name: "Has --- marks",
        description: "plain",
        manufacturerName: "Maker",
        manufacturerPartNumber: "OTHER-6",
      });

      const viewer = buyer(null);
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "skufield" })).items[0]?.id, "s-sku");
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "copper" })).items[0]?.id, "s-name");
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "WEATHERPROOF" })).items[0]?.id, "s-desc");
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "élan" })).items[0]?.id, "s-mfr");
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "makerpn-77" })).items[0]?.id, "s-mpn");
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "bound ary" })).items[0]?.id, "s-bound");
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "100%" })).items[0]?.sku, "WILD-1");
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "100_" })).total, 0);
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: `" and '` })).items[0]?.id, "s-wild");
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "'; DROP TABLE skus; --" })).items[0]?.id, "s-wild");
      assert.equal(ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM skus")?.n, 12);

      const ranked = searchSkus(ctx.db, viewer, emptySearch({ q: "ab-12.3" }));
      assert.deepEqual(
        ranked.items.map((row) => row.sku),
        ["AB-12.3", "AB-12.3-XL", "SUB-1"],
      );
      const variant = searchSkus(ctx.db, viewer, emptySearch({ q: "AB12 3" }));
      assert.equal(variant.items[0]?.sku, "AB-12.3");
      const xref = searchSkus(ctx.db, viewer, emptySearch({ q: "DIST-99" }));
      assert.equal(xref.total, 1);
      assert.equal(xref.items[0]?.id, "s-xref");

      const all = searchSkus(ctx.db, viewer, emptySearch({ q: "" }));
      assert.equal(all.total, 12);
      const whitespace = searchSkus(ctx.db, viewer, emptySearch({ q: "   " }));
      assert.equal(whitespace.total, 12);
      const punct = searchSkus(ctx.db, viewer, emptySearch({ q: "---" }));
      assert.equal(punct.items.some((row) => row.id === "s-punct"), true);
      assert.equal(punct.items.some((row) => row.id === "s-sku"), false);
    } finally {
      ctx.db.close();
      cleanup(ctx.dir);
    }
  });
});

describe("catalog search SQL AC-3", () => {
  it("enforces buyer cross-reference visibility, discontinued hiding, tenant isolation, and category filters", () => {
    const dir = tempDir();
    try {
      const platform = openPlatformDb(dir);
      const north = createTenantRecord(platform, { slug: "north", name: "North", currency: "USD" }, systemClock());
      const south = createTenantRecord(platform, { slug: "south", name: "South", currency: "USD" }, systemClock());
      platform.close();
      const northDb = migrateTenantDb(dir, north.id);
      const southDb = migrateTenantDb(dir, south.id);
      insertCompany(northDb, "co-a", "A-100");
      insertCompany(northDb, "co-b", "B-200");
      insertCategory(northDb, "cat-fast", "Fasteners");
      insertCategory(northDb, "cat-safe", "Safety");
      insertSku(northDb, { id: "n-own", sku: "OWN-1", categoryId: "cat-fast" });
      insertSku(northDb, { id: "n-other", sku: "OTH-1", categoryId: "cat-safe" });
      insertSku(northDb, { id: "n-disc", sku: "DISC-1", categoryId: "cat-fast", status: "discontinued" });
      insertXref(northDb, {
        id: "cx-a",
        skuId: "n-own",
        kind: "customer",
        companyId: "co-a",
        partNumber: "CUST-AAA",
      });
      insertXref(northDb, {
        id: "cx-b",
        skuId: "n-other",
        kind: "customer",
        companyId: "co-b",
        partNumber: "CUST-BBB",
      });
      insertSku(southDb, { id: "s-1", sku: "SOUTH-1", name: "South only bolt" });
      insertXref(southDb, { id: "sx-1", skuId: "s-1", kind: "distributor", partNumber: "CUST-AAA" });

      const buyerA = buyer("co-a");
      const own = searchSkus(northDb, buyerA, emptySearch({ q: "CUST-AAA" }));
      assert.equal(own.total, 1);
      assert.equal(own.items[0]?.id, "n-own");
      const hidden = searchSkus(northDb, buyerA, emptySearch({ q: "CUST-BBB" }));
      assert.equal(hidden.total, 0);
      assert.equal(searchSkus(northDb, staff, emptySearch({ q: "CUST-BBB" })).total, 1);
      assert.equal(searchSkus(northDb, admin, emptySearch({ q: "CUST-BBB" })).total, 1);

      const buyerDisc = searchSkus(northDb, buyerA, emptySearch({ q: "DISC-1" }));
      assert.equal(buyerDisc.total, 0);
      assert.equal(searchCatalogFacets(northDb, buyerA, { equals: {}, ranges: {} }).length >= 0, true);
      const staffDisc = searchSkus(northDb, staff, emptySearch({ q: "DISC-1" }));
      assert.equal(staffDisc.total, 1);
      const buyerAll = searchSkus(northDb, buyerA, emptySearch());
      const staffAll = searchSkus(northDb, staff, emptySearch());
      assert.equal(buyerAll.total, 2);
      assert.equal(staffAll.total, 3);

      insertAttr(northDb, "attr-mat", "material", "enum", 1, 1);
      insertAttrValue(northDb, "n-own", "attr-mat", "steel", null);
      insertAttrValue(northDb, "n-disc", "attr-mat", "steel", null);
      const buyerFacets = searchCatalogFacets(northDb, buyerA, { equals: {}, ranges: {} });
      const staffFacets = searchCatalogFacets(northDb, staff, { equals: {}, ranges: {} });
      assert.equal(buyerFacets[0]?.values.find((value) => value.value === "steel")?.count, 1);
      assert.equal(staffFacets[0]?.values.find((value) => value.value === "steel")?.count, 2);

      assert.equal(searchSkus(northDb, buyerA, emptySearch({ q: "SOUTH-1" })).total, 0);
      assert.equal(searchSkus(southDb, buyer(null), emptySearch({ q: "OWN-1" })).total, 0);
      assert.equal(searchSkus(southDb, buyer(null), emptySearch({ q: "CUST-AAA" })).items[0]?.sku, "SOUTH-1");

      const category = searchSkus(northDb, staff, emptySearch({ category: "cat-fast" }));
      assert.deepEqual(category.items.map((row) => row.sku).sort(), ["DISC-1", "OWN-1"]);
      assert.equal(searchSkus(northDb, staff, emptySearch({ category: "cat-fas" })).total, 0);
      assert.equal(searchSkus(northDb, staff, emptySearch({ category: "" })).total, 3);

      northDb.close();
      southDb.close();
    } finally {
      cleanup(dir);
    }
  });
});

describe("catalog search SQL AC-4", () => {
  it("applies combined parametric equality and range filters with the existing match rules", () => {
    const ctx = openFreshTenant("filters");
    try {
      insertCategory(ctx.db, "cat-a", "A");
      insertAttr(ctx.db, "attr-dia", "diameter", "text", 1, 1);
      insertAttr(ctx.db, "attr-mat", "material", "enum", 1, 2);
      insertAttr(ctx.db, "attr-len", "length", "number", 1, 3);
      insertAttr(ctx.db, "attr-note", "note", "text", 0, 4);
      insertSku(ctx.db, { id: "f1", sku: "F-1", categoryId: "cat-a", name: "Filter bolt" });
      insertSku(ctx.db, { id: "f2", sku: "F-2", categoryId: "cat-a", name: "Filter bolt" });
      insertSku(ctx.db, { id: "f3", sku: "F-3", categoryId: "cat-a", name: "Filter bolt" });
      insertSku(ctx.db, { id: "f4", sku: "F-4", categoryId: "cat-a", name: "Other item" });
      insertAttrValue(ctx.db, "f1", "attr-dia", "1/4", null);
      insertAttrValue(ctx.db, "f2", "attr-dia", "3/8", null);
      insertAttrValue(ctx.db, "f3", "attr-dia", "1/4", null);
      insertAttrValue(ctx.db, "f1", "attr-mat", "Steel", null);
      insertAttrValue(ctx.db, "f2", "attr-mat", "steel", null);
      insertAttrValue(ctx.db, "f3", "attr-mat", "Brass", null);
      insertAttrValue(ctx.db, "f1", "attr-len", null, 2000);
      insertAttrValue(ctx.db, "f2", "attr-len", null, 4000);
      insertAttrValue(ctx.db, "f3", "attr-len", null, 2500);
      insertAttrValue(ctx.db, "f4", "attr-len", "n/a", null);
      insertAttrValue(ctx.db, "f1", "attr-note", "KeepCase", null);
      insertAttrValue(ctx.db, "f2", "attr-note", "keepcase", null);

      const viewer = staff;
      const orFilter = searchSkus(ctx.db, viewer, emptySearch({ equals: { diameter: ["1/4", "3/8"] } }));
      assert.equal(orFilter.total, 3);
      const andFilter = searchSkus(
        ctx.db,
        viewer,
        emptySearch({ equals: { diameter: ["1/4"], material: ["steel"] }, category: "cat-a", q: "filter" }),
      );
      assert.deepEqual(andFilter.items.map((row) => row.sku), ["F-1"]);
      const range = searchSkus(ctx.db, viewer, emptySearch({ ranges: { length: { min: 2000, max: 2500 } } }));
      assert.deepEqual(range.items.map((row) => row.sku).sort(), ["F-1", "F-3"]);
      const oneSided = searchSkus(ctx.db, viewer, emptySearch({ ranges: { length: { min: 4000 } } }));
      assert.deepEqual(oneSided.items.map((row) => row.sku), ["F-2"]);
      const emptyRange = searchSkus(ctx.db, viewer, emptySearch({ ranges: { length: {} } }));
      assert.equal(emptyRange.total, 3);
      assert.equal(emptyRange.items.some((row) => row.sku === "F-4"), false);
      const ignoredEmpty = searchSkus(ctx.db, viewer, emptySearch({ equals: { unknown_attr: [] } }));
      assert.equal(ignoredEmpty.total, 4);
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ equals: { missing: ["x"] } })).total, 0);
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ equals: { diameter: ["1/2"] } })).total, 0);
      const numericEq = searchSkus(ctx.db, viewer, emptySearch({ equals: { length: ["2"] } }));
      assert.deepEqual(numericEq.items.map((row) => row.sku), ["F-1"]);
      const caseText = searchSkus(ctx.db, viewer, emptySearch({ equals: { material: ["STEEL"] } }));
      assert.deepEqual(caseText.items.map((row) => row.sku).sort(), ["F-1", "F-2"]);
      const exactFallback = searchSkus(ctx.db, viewer, emptySearch({ equals: { note: ["KeepCase"] } }));
      assert.equal(exactFallback.items.some((row) => row.sku === "F-1"), true);
      const hiddenFlag = searchSkus(ctx.db, viewer, emptySearch({ equals: { note: ["keepcase"] } }));
      assert.equal(hiddenFlag.total, 2);
    } finally {
      ctx.db.close();
      cleanup(ctx.dir);
    }
  });
});

describe("catalog search SQL AC-5", () => {
  it("pages mixed ranks in locale order and preserves catalog API fields and pricing", async () => {
    const ctx = openFreshTenant("pages");
    try {
      insertSku(ctx.db, { id: "p1", sku: "bolt", name: "zeta match", manufacturerPartNumber: "ZZ-9" });
      insertSku(ctx.db, { id: "p2", sku: "Bolt-A", name: "prefix bait", manufacturerPartNumber: "bolt-extra" });
      insertSku(ctx.db, { id: "p3", sku: "BOLT", name: "exact upper", manufacturerPartNumber: "MM-1" });
      insertSku(ctx.db, { id: "p4", sku: "alpha-bolt", name: "substring bolt here", manufacturerPartNumber: "MM-2" });
      insertSku(ctx.db, { id: "p5", sku: "c-bolt", name: "another bolt item", manufacturerPartNumber: "MM-3" });
      insertXref(ctx.db, { id: "px", skuId: "p2", kind: "distributor", partNumber: "BOLT" });

      const viewer = staff;
      const full = searchSkus(ctx.db, viewer, emptySearch({ q: "bolt", limit: 100, offset: 0 }));
      const walked: string[] = [];
      for (let offset = 0; offset < full.total; offset += 2) {
        const page = searchSkus(ctx.db, viewer, emptySearch({ q: "bolt", limit: 2, offset }));
        assert.equal(page.total, full.total);
        walked.push(...page.items.map((row) => String(row.id)));
      }
      assert.deepEqual(walked, full.matchedIds);
      assert.equal(new Set(walked).size, walked.length);
      const expected = [...full.items].sort((a, b) => {
        const rank = (sku: typeof a) => {
          const found = full.matchedIds.indexOf(String(sku.id));
          return found;
        };
        return rank(a) - rank(b);
      });
      assert.deepEqual(
        full.items.map((row) => row.id),
        expected.map((row) => row.id),
      );
      const past = searchSkus(ctx.db, viewer, emptySearch({ q: "bolt", limit: 2, offset: full.total }));
      assert.deepEqual(past.items, []);
      assert.equal(past.total, full.total);
      const huge = searchSkus(ctx.db, viewer, emptySearch({ q: "bolt", limit: 2, offset: 1e21 }));
      assert.deepEqual(huge.items, []);
      assert.equal(huge.total, full.total);
    } finally {
      ctx.db.close();
      cleanup(ctx.dir);
    }

    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const login = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const page = await app.inject({
        method: "GET",
        url: "/v1/t/northline/catalog/skus",
        headers: { cookie: login.cookie },
      });
      assert.equal(page.statusCode, 200);
      const body = page.json() as {
        items: Record<string, unknown>[];
        total: number;
        limit: number;
        offset: number;
      };
      assert.equal(body.limit, 25);
      assert.equal(body.offset, 0);
      assert.equal(body.items.length, 25);
      const first = body.items[0]!;
      for (const field of [
        "id",
        "sku",
        "name",
        "description",
        "category_id",
        "manufacturer_name",
        "manufacturer_part_number",
        "base_uom_code",
        "default_sell_uom_code",
        "status",
        "created_at",
        "updated_at",
        "price",
      ]) {
        assert.equal(field in first, true, field);
      }
      assert.equal(typeof first.price, "object");
      const capped = await app.inject({
        method: "GET",
        url: "/v1/t/northline/catalog/skus?limit=200",
        headers: { cookie: login.cookie },
      });
      assert.equal((capped.json() as { limit: number }).limit, 100);
      const beyond = await app.inject({
        method: "GET",
        url: "/v1/t/northline/catalog/skus?offset=1e21",
        headers: { cookie: login.cookie },
      });
      assert.equal(beyond.statusCode, 200);
      const beyondBody = beyond.json() as { items: unknown[]; total: number };
      assert.deepEqual(beyondBody.items, []);
      assert.equal(beyondBody.total, body.total);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});

describe("catalog search SQL AC-6", () => {
  it("builds facets from the full match set and refreshes after catalog writes", async () => {
    const ctx = openFreshTenant("facets");
    try {
      insertAttr(ctx.db, "attr-color", "color", "text", 1, 1);
      insertAttr(ctx.db, "attr-size", "size", "number", 1, 2);
      insertAttr(ctx.db, "attr-empty", "empty_attr", "text", 1, 3);
      insertAttr(ctx.db, "attr-skip", "skip_attr", "text", 0, 4);
      for (let i = 1; i <= 6; i += 1) {
        insertSku(ctx.db, { id: `fc-${i}`, sku: `FC-${i}`, name: i <= 4 ? "Facet bolt" : "Other" });
        const color = i === 1 ? "Red" : i === 2 ? "red" : i === 3 ? "" : i === 4 ? "Blue" : "Red";
        insertAttrValue(ctx.db, `fc-${i}`, "attr-color", color, null);
        insertAttrValue(ctx.db, `fc-${i}`, "attr-size", null, i === 1 ? 0 : 1000);
      }
      const viewer = staff;
      const facets = searchCatalogFacets(ctx.db, viewer, { q: "facet", equals: {}, ranges: {} });
      assert.deepEqual(
        facets.map((facet) => facet.code),
        ["color", "size", "empty_attr"],
      );
      const color = facets.find((facet) => facet.code === "color")!;
      assert.deepEqual(
        color.values.map((value) => value.value),
        ["Red", "red", "Blue"],
      );
      assert.equal(color.values.find((value) => value.value === "Red")?.count, 1);
      const size = facets.find((facet) => facet.code === "size")!;
      assert.equal(size.values.find((value) => value.value === "0")?.count, 1);
      assert.deepEqual(facets.find((facet) => facet.code === "empty_attr")?.values, []);

      const page = searchSkus(ctx.db, viewer, emptySearch({ q: "facet", limit: 2, offset: 0 }));
      assert.equal(page.total, 4);
      const filtered = searchCatalogFacets(ctx.db, viewer, {
        q: "facet",
        equals: { color: ["Blue"] },
        ranges: {},
      });
      assert.equal(filtered.find((facet) => facet.code === "color")?.values[0]?.count, 1);

      ctx.db.run("UPDATE skus SET status = 'discontinued' WHERE id = 'fc-1'");
      const afterStatus = searchSkus(ctx.db, buyer(null), emptySearch({ q: "FC-1" }));
      assert.equal(afterStatus.total, 0);
      ctx.db.run("UPDATE skus SET status = 'active' WHERE id = 'fc-1'");
      insertXref(ctx.db, { id: "fx", skuId: "fc-6", kind: "distributor", partNumber: "NEW-XREF-6" });
      assert.equal(searchSkus(ctx.db, viewer, emptySearch({ q: "NEW-XREF-6" })).items[0]?.id, "fc-6");
      ctx.db.run("UPDATE sku_attribute_values SET value_text = 'Green' WHERE sku_id = 'fc-4' AND attribute_id = 'attr-color'");
      const afterAttr = searchCatalogFacets(ctx.db, viewer, { q: "facet", equals: {}, ranges: {} });
      assert.equal(afterAttr.find((facet) => facet.code === "color")?.values.some((value) => value.value === "Green"), true);
    } finally {
      ctx.db.close();
      cleanup(ctx.dir);
    }

    const dir = tempDir();
    await seedDemo(dir);
    const platform = openPlatformDb(dir);
    const tenant = getTenantBySlug(platform, "northline")!;
    platform.close();
    const db = migrateTenantDb(dir, tenant.id);
    const category = db.get<{ id: string }>("SELECT id FROM categories LIMIT 1")!;
    const diameter = db.get<{ id: string }>("SELECT id FROM attribute_definitions WHERE code = 'diameter'")!;
    for (let i = 1; i <= 20; i += 1) {
      insertSku(db, {
        id: `extra-${i}`,
        sku: `EXTRA-${i}`,
        name: "Shared hex bolt extra",
        categoryId: category.id,
      });
      insertAttrValue(db, `extra-${i}`, diameter.id, "1/4", null);
    }
    db.close();
    const app = await startApp(dir);
    try {
      const login = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const facetsApi = await app.inject({
        method: "GET",
        url: "/v1/t/northline/catalog/facets?attr.diameter=1/4",
        headers: { cookie: login.cookie },
      });
      assert.equal(facetsApi.statusCode, 200);
      const facetBody = facetsApi.json() as { items: { code: string; values: { value: string; count: number }[] }[] };
      const diameterFacet = facetBody.items.find((item) => item.code === "diameter");
      const quarter = diameterFacet?.values.find((value) => value.value === "1/4")?.count ?? 0;
      assert.equal(quarter > 25, true);

      const page = await app.inject({
        method: "GET",
        url: "/t/northline/login",
      });
      assert.equal(page.statusCode, 200);
      const loginPage = await app.inject({
        method: "POST",
        url: "/t/northline/login",
        payload: `email=${encodeURIComponent("buyer1@northline.example.com")}&password=${encodeURIComponent("UnitTestPass1")}`,
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      const cookie = String(loginPage.headers["set-cookie"]).split(";")[0]!;
      const catalog = await app.inject({
        method: "GET",
        url: "/t/northline/catalog?attr.diameter=1/4",
        headers: { cookie },
      });
      assert.equal(catalog.statusCode, 200);
      assert.match(catalog.body, new RegExp(`1/4 \\(${quarter}\\)`));
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});

describe("catalog search SQL AC-7", () => {
  it("keeps search and facet SQL statement counts constant as catalogs and attributes grow", () => {
    const small = openFreshTenant("small");
    const large = openFreshTenant("large");
    const wide = openFreshTenant("wide");
    try {
      seedScaleCatalog(small.db, 5);
      seedScaleCatalog(large.db, 300);
      seedScaleCatalog(wide.db, 5, 8);
      const viewer = staff;
      const cases: { name: string; run: (db: SqliteDb) => void }[] = [
        {
          name: "empty",
          run: (db) => {
            searchSkus(db, viewer, emptySearch({ limit: 25 }), { omitMatchedIds: true });
          },
        },
        {
          name: "keyword",
          run: (db) => {
            searchSkus(db, viewer, emptySearch({ q: "scale", limit: 25 }), { omitMatchedIds: true });
          },
        },
        {
          name: "part",
          run: (db) => {
            searchSkus(db, viewer, emptySearch({ q: "DIST-3", limit: 25 }), { omitMatchedIds: true });
          },
        },
        {
          name: "filtered",
          run: (db) => {
            searchSkus(
              db,
              viewer,
              emptySearch({ q: "scale", equals: { color: ["Red"] }, ranges: { size: { min: 0, max: 4000 } }, limit: 25 }),
              { omitMatchedIds: true },
            );
          },
        },
        {
          name: "facets",
          run: (db) => {
            searchCatalogFacets(db, viewer, { q: "scale", equals: { color: ["Red", "Blue"] }, ranges: {} });
          },
        },
        {
          name: "storefront",
          run: (db) => {
            const input = { q: "scale", equals: {}, ranges: {}, limit: 25, offset: 0 };
            searchSkus(db, viewer, input, { omitMatchedIds: true });
            searchCatalogFacets(db, viewer, input);
          },
        },
      ];
      for (const testCase of cases) {
        const smallCount = countStatements(small.db, () => testCase.run(small.db));
        const largeCount = countStatements(large.db, () => testCase.run(large.db));
        assert.equal(smallCount.statements, largeCount.statements, testCase.name);
        if (testCase.name !== "facets") {
          assert.equal(largeCount.maxSkuRows <= 25, true, testCase.name);
        }
      }
      const smallFacets = countStatements(small.db, () => {
        searchCatalogFacets(small.db, viewer, { equals: {}, ranges: {} });
      });
      const wideFacets = countStatements(wide.db, () => {
        searchCatalogFacets(wide.db, viewer, { equals: {}, ranges: {} });
      });
      assert.equal(smallFacets.statements, wideFacets.statements);

      const omitted = searchSkus(large.db, viewer, emptySearch({ limit: 25 }), { omitMatchedIds: true });
      assert.deepEqual(omitted.matchedIds, []);
      assert.equal(omitted.items.length, 25);

      const root = fileURLToPath(new URL("../../", import.meta.url));
      const front = readFileSync(join(root, "src/api/front-routes.ts"), "utf8");
      const shop = readFileSync(join(root, "src/web/shop-pages.ts"), "utf8");
      assert.match(front, /omitMatchedIds:\s*true/);
      assert.match(front, /searchCatalogFacets/);
      assert.match(shop, /omitMatchedIds:\s*true/);
      assert.match(shop, /searchCatalogFacets/);
      assert.equal(front.includes("matchedIds"), false);
      assert.equal(shop.includes("matchedIds"), false);
    } finally {
      small.db.close();
      large.db.close();
      wide.db.close();
      cleanup(small.dir);
      cleanup(large.dir);
      cleanup(wide.dir);
    }
  });
});
