import { mkdirSync } from "node:fs";
import { isoNow, systemClock, type Clock } from "../src/clock.js";
import { requireDemoPassword } from "../src/config.js";
import { normalizePartNumber } from "../src/crypto.js";
import { migrateAll, migrateTenantDb, openPlatformDb } from "../src/db/migrate.js";
import { tenantFilesRoot } from "../src/db/paths.js";
import type { SqliteDb } from "../src/db/sqlite.js";
import { hashPassword, sha256Hex } from "../src/crypto.js";
import { createTenantRecord, getTenantBySlug } from "../src/platform/registry.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../src/crypto.js";
import { minimalPdf } from "./pdf.js";

type TenantSeed = {
  slug: string;
  name: string;
  currency: string;
  listBump: number;
};

const TENANTS: TenantSeed[] = [
  { slug: "northline", name: "Northline Industrial Supply", currency: "USD", listBump: 0 },
  { slug: "harbor", name: "Harbor Building Materials", currency: "CAD", listBump: 250 },
];

function id(slug: string, key: string): string {
  const hex = sha256Hex(`${slug}:${key}`).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function ensureUser(
  db: SqliteDb,
  clock: Clock,
  slug: string,
  key: string,
  email: string,
  displayName: string,
  role: string,
  companyId: string | null,
  passwordHash: { hash: string; salt: string },
) {
  const existing = db.get("SELECT id FROM users WHERE email = ?", [email]);
  if (existing) return String(existing.id);
  const userId = id(slug, key);
  const now = isoNow(clock);
  db.run(
    `INSERT INTO users (id, email, display_name, password_hash, password_salt, role, company_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    [userId, email, displayName, passwordHash.hash, passwordHash.salt, role, companyId, now, now],
  );
  return userId;
}

function upsertCompany(db: SqliteDb, clock: Clock, slug: string, key: string, account: string, name: string) {
  const companyId = id(slug, key);
  const existing = db.get("SELECT id FROM companies WHERE id = ?", [companyId]);
  if (existing) return companyId;
  const now = isoNow(clock);
  db.run(
    `INSERT INTO companies (id, account_number, name, status, default_payment_terms_code, created_at, updated_at)
     VALUES (?, ?, ?, 'active', 'NET_30', ?, ?)`,
    [companyId, account, name, now, now],
  );
  for (const code of ["PREPAID", "NET_15", "NET_30"]) {
    db.run("INSERT OR IGNORE INTO company_payment_terms (company_id, terms_code) VALUES (?, ?)", [companyId, code]);
  }
  return companyId;
}

function upsertLocation(
  db: SqliteDb,
  slug: string,
  key: string,
  companyId: string,
  kind: "branch" | "job_site",
  code: string,
  name: string,
  city: string,
) {
  const locationId = id(slug, key);
  if (db.get("SELECT id FROM company_locations WHERE id = ?", [locationId])) return locationId;
  db.run(
    `INSERT INTO company_locations (id, company_id, kind, code, name, address_line1, address_line2, city, region, postal_code, country, status)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'EX', '00000', 'US', 'active')`,
    [locationId, companyId, kind, code, name, "100 Example Industrial Way", city],
  );
  return locationId;
}

function seedCatalog(db: SqliteDb, clock: Clock, tenant: TenantSeed) {
  const now = isoNow(clock);
  const categories = [
    { key: "cat-fasten", name: tenant.slug === "northline" ? "Fasteners" : "Lumber" },
    { key: "cat-mro", name: tenant.slug === "northline" ? "MRO Supplies" : "Concrete" },
    { key: "cat-safety", name: tenant.slug === "northline" ? "Safety" : "Roofing" },
  ];
  for (const cat of categories) {
    const cid = id(tenant.slug, cat.key);
    db.run("INSERT OR IGNORE INTO categories (id, name, parent_id) VALUES (?, ?, NULL)", [cid, cat.name]);
  }
  const attrs = [
    { key: "attr-dia", code: "diameter", label: "Diameter", type: "text", unit: "in", filter: 1, order: 1 },
    { key: "attr-len", code: "length", label: "Length", type: "number", unit: "in", filter: 1, order: 2 },
    { key: "attr-mat", code: "material", label: "Material", type: "enum", unit: null, filter: 1, order: 3 },
    { key: "attr-grd", code: "grade", label: "Grade", type: "enum", unit: null, filter: 1, order: 4 },
    { key: "attr-fin", code: "finish", label: "Finish", type: "enum", unit: null, filter: 1, order: 5 },
    { key: "attr-thk", code: "thickness", label: "Thickness", type: "number", unit: "in", filter: 1, order: 6 },
  ];
  for (const attr of attrs) {
    db.run(
      "INSERT OR IGNORE INTO attribute_definitions (id, code, label, data_type, unit, filterable, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id(tenant.slug, attr.key), attr.code, attr.label, attr.type, attr.unit, attr.filter, attr.order],
    );
  }

  const materials = ["steel", "stainless", "brass"];
  const grades = ["2", "5", "8"];
  const finishes = ["zinc", "plain", "hot-dip"];
  for (let i = 1; i <= 26; i += 1) {
    const skuCode = i === 1 ? "SHARED-100" : `${tenant.slug.slice(0, 2).toUpperCase()}-${String(i).padStart(3, "0")}`;
    const skuId = id(tenant.slug, `sku-${skuCode}`);
    const cat = categories[(i - 1) % 3]!;
    const discontinued = i === 26 ? "discontinued" : "active";
    db.run(
      `INSERT OR IGNORE INTO skus (id, sku, name, description, category_id, manufacturer_name, manufacturer_part_number, base_uom_code, default_sell_uom_code, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'EA', 'EA', ?, ?, ?)`,
      [
        skuId,
        skuCode,
        i === 1 ? "Shared hex bolt" : `${cat.name} item ${i}`,
        `Fictional ${cat.name.toLowerCase()} product ${i} for demo catalogs.`,
        id(tenant.slug, cat.key),
        "Example Fastener Co",
        i === 1 ? "MFG-SHARED-100" : `MFG-${skuCode}`,
        discontinued,
        now,
        now,
      ],
    );
    const uoms = [
      ["EA", 1000, 1, 1000, 1000],
      ["BX", 100000, 1, 1000, 1000],
      ["CS", 500000, 1, 1000, 1000],
      ["PL", 4800000, 1, 1000, 1000],
    ] as const;
    for (const [code, factor, sellable, min, inc] of uoms) {
      db.run(
        `INSERT OR IGNORE INTO sku_uoms (sku_id, uom_code, factor_to_base_milli, sellable, min_qty_milli, qty_increment_milli)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [skuId, code, factor, sellable, min, inc],
      );
    }
    if (i % 5 === 0) {
      db.run(
        `INSERT OR IGNORE INTO sku_uoms (sku_id, uom_code, factor_to_base_milli, sellable, min_qty_milli, qty_increment_milli)
         VALUES (?, 'LF', 1000, 1, 1000, 1000)`,
        [skuId],
      );
    }
    const values: [string, string | null, number | null][] = [
      ["attr-dia", i % 2 === 0 ? "1/4" : "3/8", null],
      ["attr-len", null, (1 + (i % 6)) * 1000],
      ["attr-mat", materials[i % 3]!, null],
      ["attr-grd", grades[i % 3]!, null],
      ["attr-fin", finishes[i % 3]!, null],
      ["attr-thk", null, (i % 4) * 250],
    ];
    for (const [attrKey, text, num] of values) {
      db.run(
        "INSERT OR IGNORE INTO sku_attribute_values (sku_id, attribute_id, value_text, value_number_milli) VALUES (?, ?, ?, ?)",
        [skuId, id(tenant.slug, attrKey), text, num],
      );
    }
    const mfrPn = i === 1 ? "MFG-SHARED-100" : `MFG-${skuCode}`;
    db.run(
      `INSERT OR IGNORE INTO part_cross_references (id, sku_id, kind, company_id, part_number, part_number_normalized, label)
       VALUES (?, ?, 'manufacturer', NULL, ?, ?, 'Manufacturer')`,
      [id(tenant.slug, `xref-mfr-${skuCode}`), skuId, mfrPn, normalizePartNumber(mfrPn)],
    );
  }
}

function seedPricing(
  db: SqliteDb,
  clock: Clock,
  tenant: TenantSeed,
  companyA: string,
  locationA: string,
) {
  const now = isoNow(clock);
  const listId = id(tenant.slug, "pl-list");
  const breakId = id(tenant.slug, "pl-break");
  const contractId = id(tenant.slug, "pl-contract");
  const locContractId = id(tenant.slug, "pl-loc-contract");
  db.run(
    `INSERT OR IGNORE INTO price_lists (id, name, kind, company_id, location_id, effective_from, effective_to, status, created_at, updated_at)
     VALUES (?, 'Standard list', 'list', NULL, NULL, '2020-01-01', NULL, 'active', ?, ?)`,
    [listId, now, now],
  );
  db.run(
    `INSERT OR IGNORE INTO price_lists (id, name, kind, company_id, location_id, effective_from, effective_to, status, created_at, updated_at)
     VALUES (?, 'Quantity breaks', 'break', NULL, NULL, '2020-01-01', NULL, 'active', ?, ?)`,
    [breakId, now, now],
  );
  db.run(
    `INSERT OR IGNORE INTO price_lists (id, name, kind, company_id, location_id, effective_from, effective_to, status, created_at, updated_at)
     VALUES (?, 'Company A contract', 'contract', ?, NULL, '2020-01-01', NULL, 'active', ?, ?)`,
    [contractId, companyA, now, now],
  );
  db.run(
    `INSERT OR IGNORE INTO price_lists (id, name, kind, company_id, location_id, effective_from, effective_to, status, created_at, updated_at)
     VALUES (?, 'Company A job-site contract', 'contract', ?, ?, '2020-01-01', NULL, 'active', ?, ?)`,
    [locContractId, companyA, locationA, now, now],
  );

  for (let i = 1; i <= 25; i += 1) {
    const skuCode = i === 1 ? "SHARED-100" : `${tenant.slug.slice(0, 2).toUpperCase()}-${String(i).padStart(3, "0")}`;
    const skuId = id(tenant.slug, `sku-${skuCode}`);
    const listPrice = 1000 + i * 25 + tenant.listBump;
    db.run(
      `INSERT OR IGNORE INTO price_list_items (id, price_list_id, sku_id, uom_code, min_qty_milli, unit_price_minor)
       VALUES (?, ?, ?, 'EA', 1000, ?)`,
      [id(tenant.slug, `pli-list-${skuCode}`), listId, skuId, listPrice],
    );
    db.run(
      `INSERT OR IGNORE INTO price_list_items (id, price_list_id, sku_id, uom_code, min_qty_milli, unit_price_minor)
       VALUES (?, ?, ?, 'BX', 1000, ?)`,
      [id(tenant.slug, `pli-list-bx-${skuCode}`), listId, skuId, listPrice * 90],
    );
    db.run(
      `INSERT OR IGNORE INTO price_list_items (id, price_list_id, sku_id, uom_code, min_qty_milli, unit_price_minor)
       VALUES (?, ?, ?, 'EA', 10000, ?)`,
      [id(tenant.slug, `pli-brk-${skuCode}`), breakId, skuId, listPrice - 50],
    );
    if (i <= 8) {
      db.run(
        `INSERT OR IGNORE INTO price_list_items (id, price_list_id, sku_id, uom_code, min_qty_milli, unit_price_minor)
         VALUES (?, ?, ?, 'EA', 1000, ?)`,
        [id(tenant.slug, `pli-con-${skuCode}`), contractId, skuId, listPrice - 120],
      );
    }
    if (i === 1) {
      db.run(
        `INSERT OR IGNORE INTO price_list_items (id, price_list_id, sku_id, uom_code, min_qty_milli, unit_price_minor)
         VALUES (?, ?, ?, 'EA', 5000, ?)`,
        [id(tenant.slug, `pli-con-tier-${skuCode}`), contractId, skuId, listPrice - 180],
      );
      db.run(
        `INSERT OR IGNORE INTO price_list_items (id, price_list_id, sku_id, uom_code, min_qty_milli, unit_price_minor)
         VALUES (?, ?, ?, 'EA', 1000, ?)`,
        [id(tenant.slug, `pli-loc-${skuCode}`), locContractId, skuId, listPrice - 200],
      );
    }
  }
}

function seedDocs(db: SqliteDb, dataDir: string, tenantId: string, slug: string, actorId: string, clock: Clock) {
  const fileRoot = tenantFilesRoot(dataDir, tenantId);
  mkdirSync(fileRoot, { recursive: true });
  const skuId = id(slug, "sku-SHARED-100");
  const docs = [
    { key: "doc-spec", kind: "spec_sheet", title: "Shared bolt spec sheet", file: "shared-spec.pdf" },
    { key: "doc-sds", kind: "sds", title: "Shared bolt SDS", file: "shared-sds.pdf" },
  ];
  for (const doc of docs) {
    const docId = id(slug, doc.key);
    if (db.get("SELECT id FROM sku_documents WHERE id = ?", [docId])) continue;
    const bytes = minimalPdf(doc.title);
    const storageKey = `${id(slug, doc.key).replace(/-/g, "").slice(0, 32)}.pdf`;
    writeFileSync(join(fileRoot, storageKey), bytes);
    db.run(
      `INSERT INTO sku_documents (id, sku_id, kind, title, original_filename, storage_key, content_type, byte_size, sha256, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'application/pdf', ?, ?, ?, ?)`,
      [docId, skuId, doc.kind, doc.title, doc.file, storageKey, bytes.length, sha256Hex(bytes), actorId, isoNow(clock)],
    );
  }
}

function seedOrders(
  db: SqliteDb,
  clock: Clock,
  tenant: TenantSeed,
  companyId: string,
  locationId: string,
  buyerId: string,
) {
  const now = isoNow(clock);
  const orderId = id(tenant.slug, "seed-order");
  if (!db.get("SELECT id FROM orders WHERE id = ?", [orderId])) {
    const skuId = id(tenant.slug, "sku-SHARED-100");
    db.run(
      `INSERT INTO orders (id, number, kind, company_id, location_id, buyer_user_id, po_number, payment_terms_code, requested_date, notes, status, currency, subtotal_minor, quoted_total_minor, quote_valid_until, quote_note, created_at, updated_at, version)
       VALUES (?, 'SO-000001', 'order', ?, ?, ?, 'PO-DEMO-1', 'NET_30', NULL, 'Seed order', 'submitted', ?, 900, NULL, NULL, NULL, ?, ?, 1)`,
      [orderId, companyId, locationId, buyerId, tenant.currency, now, now],
    );
    db.run(
      `INSERT INTO order_lines (id, order_id, line_number, sku_id, sku_snapshot, name_snapshot, uom_code, qty_milli, base_qty_milli, unit_price_minor, price_source, price_list_id, line_total_minor, quoted_unit_price_minor)
       VALUES (?, ?, 1, ?, 'SHARED-100', 'Shared hex bolt', 'EA', 1000, 1000, 900, 'list', ?, 900, NULL)`,
      [id(tenant.slug, "seed-order-line"), orderId, skuId, id(tenant.slug, "pl-list")],
    );
    db.run(
      `INSERT INTO order_status_events (id, order_id, from_status, to_status, note, actor_user_id, created_at)
       VALUES (?, ?, NULL, 'submitted', 'Seeded', ?, ?)`,
      [id(tenant.slug, "seed-order-event"), orderId, buyerId, now],
    );
    db.run("UPDATE order_sequences SET next_value = 2 WHERE kind = 'order' AND next_value < 2");
  }
  const rfqId = id(tenant.slug, "seed-rfq");
  if (!db.get("SELECT id FROM orders WHERE id = ?", [rfqId])) {
    const skuId = id(tenant.slug, "sku-SHARED-100");
    db.run(
      `INSERT INTO orders (id, number, kind, company_id, location_id, buyer_user_id, po_number, payment_terms_code, requested_date, notes, status, currency, subtotal_minor, quoted_total_minor, quote_valid_until, quote_note, created_at, updated_at, version)
       VALUES (?, 'RFQ-000001', 'rfq', ?, ?, ?, NULL, NULL, NULL, 'Seed RFQ', 'submitted', ?, 900, NULL, NULL, NULL, ?, ?, 1)`,
      [rfqId, companyId, locationId, buyerId, tenant.currency, now, now],
    );
    db.run(
      `INSERT INTO order_lines (id, order_id, line_number, sku_id, sku_snapshot, name_snapshot, uom_code, qty_milli, base_qty_milli, unit_price_minor, price_source, price_list_id, line_total_minor, quoted_unit_price_minor)
       VALUES (?, ?, 1, ?, 'SHARED-100', 'Shared hex bolt', 'EA', 1000, 1000, 900, 'list', ?, 900, NULL)`,
      [id(tenant.slug, "seed-rfq-line"), rfqId, skuId, id(tenant.slug, "pl-list")],
    );
    db.run(
      `INSERT INTO order_status_events (id, order_id, from_status, to_status, note, actor_user_id, created_at)
       VALUES (?, ?, NULL, 'submitted', 'Seeded', ?, ?)`,
      [id(tenant.slug, "seed-rfq-event"), rfqId, buyerId, now],
    );
    db.run("UPDATE order_sequences SET next_value = 2 WHERE kind = 'rfq' AND next_value < 2");
  }
}

export async function runSeed(dataDir: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const password = requireDemoPassword(env);
  const clock = systemClock();
  migrateAll(dataDir);
  const platform = openPlatformDb(dataDir, clock);
  const passwordHash = await hashPassword(password);
  try {
    for (const tenant of TENANTS) {
      let record = getTenantBySlug(platform, tenant.slug);
      if (!record) {
        record = createTenantRecord(platform, tenant, clock);
      }
      const db = migrateTenantDb(dataDir, record.id, clock);
      try {
        const companyA = upsertCompany(db, clock, tenant.slug, "co-a", "A-100", `${tenant.name} Customer Alpha`);
        const companyB = upsertCompany(db, clock, tenant.slug, "co-b", "B-200", `${tenant.name} Customer Beta`);
        const locA1 = upsertLocation(db, tenant.slug, "loc-a-br", companyA, "branch", "BR1", "Alpha Branch", "Sample City");
        const locA2 = upsertLocation(db, tenant.slug, "loc-a-js", companyA, "job_site", "JS1", "Alpha Job Site", "Sample City");
        upsertLocation(db, tenant.slug, "loc-b-br", companyB, "branch", "BR1", "Beta Branch", "Sample City");
        upsertLocation(db, tenant.slug, "loc-b-js", companyB, "job_site", "JS1", "Beta Job Site", "Sample City");
        const adminId = await ensureUser(
          db, clock, tenant.slug, "user-admin", `admin@${tenant.slug}.example.com`, "Demo Admin", "distributor_admin", null, passwordHash,
        );
        await ensureUser(
          db, clock, tenant.slug, "user-staff", `staff@${tenant.slug}.example.com`, "Demo Staff", "distributor_staff", null, passwordHash,
        );
        const buyer1 = await ensureUser(
          db, clock, tenant.slug, "user-b1", `buyer1@${tenant.slug}.example.com`, "Demo Buyer One", "buyer", companyA, passwordHash,
        );
        await ensureUser(
          db, clock, tenant.slug, "user-b2", `buyer2@${tenant.slug}.example.com`, "Demo Buyer Two", "buyer", companyA, passwordHash,
        );
        await ensureUser(
          db, clock, tenant.slug, "user-b3", `buyer3@${tenant.slug}.example.com`, "Demo Buyer Three", "buyer", companyB, passwordHash,
        );
        await ensureUser(
          db, clock, tenant.slug, "user-b4", `buyer4@${tenant.slug}.example.com`, "Demo Buyer Four", "buyer", companyB, passwordHash,
        );
        seedCatalog(db, clock, tenant);
        const sharedSku = id(tenant.slug, "sku-SHARED-100");
        db.run(
          `INSERT OR IGNORE INTO part_cross_references (id, sku_id, kind, company_id, part_number, part_number_normalized, label)
           VALUES (?, ?, 'customer', ?, 'CUST-SHARED-9', ?, 'Customer')`,
          [id(tenant.slug, "xref-cust-shared"), sharedSku, companyA, normalizePartNumber("CUST-SHARED-9")],
        );
        db.run(
          `INSERT OR IGNORE INTO part_cross_references (id, sku_id, kind, company_id, part_number, part_number_normalized, label)
           VALUES (?, ?, 'distributor', NULL, 'DIST-SHARED-100', ?, 'Distributor alt')`,
          [id(tenant.slug, "xref-dist-shared"), sharedSku, normalizePartNumber("DIST-SHARED-100")],
        );
        seedPricing(db, clock, tenant, companyA, locA2);
        seedDocs(db, dataDir, record.id, tenant.slug, adminId, clock);
        seedOrders(db, clock, tenant, companyA, locA1, buyer1);
      } finally {
        db.close();
      }
    }
  } finally {
    platform.close();
  }
}
