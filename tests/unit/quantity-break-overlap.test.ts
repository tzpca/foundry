import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { systemClock } from "../../src/clock.js";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import type { SqliteDb } from "../../src/db/sqlite.js";
import { AppError } from "../../src/errors.js";
import { newId } from "../../src/ids.js";
import {
  assertNoPriceOverlap,
  createPriceList,
  resolvePrice,
  updatePriceList,
  upsertPriceListItem,
} from "../../src/modules/pricing/service.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

const OVERLAP_MESSAGE = "Overlapping quantity-break price for the same SKU, UOM, and tier.";
const SYNTHETIC_TIER = 20000;
const OTHER_TIER = 30000;

type PriceList = {
  id: string;
  name: string;
  kind: string;
  status: string;
  effective_from: string;
  effective_to: string | null;
};

function isOverlap(error: unknown): boolean {
  return error instanceof AppError
    && error.status === 409
    && error.code === "price_overlap"
    && error.message === OVERLAP_MESSAGE;
}

function openTenant(dir: string, slug: string): SqliteDb {
  const platform = openPlatformDb(dir);
  const tenant = getTenantBySlug(platform, slug)!;
  platform.close();
  return migrateTenantDb(dir, tenant.id);
}

function skuByCode(db: SqliteDb, code: string): { id: string } {
  return db.get<{ id: string }>("SELECT id FROM skus WHERE sku = ?", [code])!;
}

function companyByAccount(db: SqliteDb, account: string): { id: string } {
  return db.get<{ id: string }>("SELECT id FROM companies WHERE account_number = ?", [account])!;
}

function snapshot(db: SqliteDb) {
  return {
    lists: db.all("SELECT * FROM price_lists ORDER BY id"),
    items: db.all("SELECT * FROM price_list_items ORDER BY id"),
    audit: db.all("SELECT * FROM audit_events ORDER BY id"),
  };
}

function createBreak(
  db: SqliteDb,
  name: string,
  effectiveFrom: string,
  effectiveTo: string | null = null,
  status: "active" | "inactive" = "active",
): PriceList {
  return createPriceList(db, systemClock(), {
    name,
    kind: "break",
    effectiveFrom,
    effectiveTo,
    status,
  }, null) as PriceList;
}

function addItem(
  db: SqliteDb,
  listId: string,
  skuId: string,
  minQtyMilli: number,
  unitPriceMinor = 900,
  uomCode = "EA",
) {
  return upsertPriceListItem(db, systemClock(), listId, {
    skuId,
    uomCode,
    minQtyMilli,
    unitPriceMinor,
  }, null);
}

function insertLegacyBreak(
  db: SqliteDb,
  input: {
    name: string;
    skuId: string;
    minQtyMilli: number;
    unitPriceMinor: number;
    effectiveFrom: string;
    effectiveTo: string | null;
  },
): string {
  const id = newId();
  const now = "2026-01-01T00:00:00.000Z";
  db.run(
    `INSERT INTO price_lists (id, name, kind, company_id, location_id, effective_from, effective_to, status, created_at, updated_at)
     VALUES (?, ?, 'break', NULL, NULL, ?, ?, 'active', ?, ?)`,
    [id, input.name, input.effectiveFrom, input.effectiveTo, now, now],
  );
  db.run(
    `INSERT INTO price_list_items (id, price_list_id, sku_id, uom_code, min_qty_milli, unit_price_minor)
     VALUES (?, ?, ?, 'EA', ?, ?)`,
    [newId(), id, input.skuId, input.minQtyMilli, input.unitPriceMinor],
  );
  return id;
}

describe("quantity-break overlap", () => {
  it("AC-1 rejects a conflicting break tier and allows an empty overlapping break list", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const db = openTenant(dir, "northline");
    try {
      const sku = skuByCode(db, "SHARED-100");
      const first = createBreak(db, "Break A", "2026-01-01", "2026-12-31");
      addItem(db, first.id, sku.id, SYNTHETIC_TIER, 880);

      const empty = createBreak(db, "Empty overlapping break", "2026-06-01", "2026-06-30");
      assert.equal(empty.kind, "break");
      assert.equal(empty.status, "active");

      assert.throws(
        () => addItem(db, empty.id, sku.id, SYNTHETIC_TIER, 870),
        isOverlap,
      );
      assert.throws(
        () => assertNoPriceOverlap(
          db,
          {
            kind: "break",
            companyId: null,
            locationId: null,
            effectiveFrom: "2026-03-01",
            effectiveTo: "2026-09-01",
            status: "active",
          },
          [{ skuId: sku.id, uomCode: "EA", minQtyMilli: SYNTHETIC_TIER }],
        ),
        isOverlap,
      );
    } finally {
      db.close();
      cleanup(dir);
    }
  });

  it("AC-2 rejects conflicting updates and leaves stored rows unchanged", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const db = openTenant(dir, "northline");
    try {
      const sku = skuByCode(db, "SHARED-100");
      const company = companyByAccount(db, "B-200");

      const early = createBreak(db, "Early break", "2026-01-01", "2026-03-31");
      addItem(db, early.id, sku.id, SYNTHETIC_TIER, 860);
      const later = createBreak(db, "Later break", "2026-07-01", "2026-09-30");
      addItem(db, later.id, sku.id, SYNTHETIC_TIER, 850);

      const beforeExtend = snapshot(db);
      assert.throws(
        () => updatePriceList(db, systemClock(), later.id, { effectiveFrom: "2026-03-01" }, null),
        isOverlap,
      );
      assert.deepEqual(snapshot(db), beforeExtend);

      const inactive = createBreak(db, "Inactive break", "2026-01-01", "2026-12-31", "inactive");
      addItem(db, inactive.id, sku.id, SYNTHETIC_TIER, 840);
      const beforeActivate = snapshot(db);
      assert.throws(
        () => updatePriceList(db, systemClock(), inactive.id, { status: "active" }, null),
        isOverlap,
      );
      assert.deepEqual(snapshot(db), beforeActivate);

      const contract = createPriceList(db, systemClock(), {
        name: "Populated contract",
        kind: "contract",
        companyId: company.id,
        effectiveFrom: "2026-01-01",
        effectiveTo: "2026-12-31",
      }, null) as PriceList;
      addItem(db, contract.id, sku.id, SYNTHETIC_TIER, 830);
      const beforeKindChange = snapshot(db);
      assert.throws(
        () => updatePriceList(db, systemClock(), contract.id, { kind: "break", companyId: null }, null),
        isOverlap,
      );
      assert.deepEqual(snapshot(db), beforeKindChange);

      const conflictTarget = createBreak(db, "Conflict target", "2026-01-01", "2026-12-31");
      const beforeItem = snapshot(db);
      assert.throws(
        () => addItem(db, conflictTarget.id, sku.id, SYNTHETIC_TIER, 820),
        isOverlap,
      );
      assert.deepEqual(snapshot(db), beforeItem);
    } finally {
      db.close();
      cleanup(dir);
    }
  });

  it("AC-3 accepts disjoint date windows and rejects shared inclusive boundaries", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const db = openTenant(dir, "northline");
    try {
      const sku = skuByCode(db, "SHARED-100");

      const january = createBreak(db, "January break", "2027-01-01", "2027-01-31");
      addItem(db, january.id, sku.id, SYNTHETIC_TIER, 810);

      const before = createBreak(db, "Before January", "2026-12-01", "2026-12-31");
      addItem(db, before.id, sku.id, SYNTHETIC_TIER, 809);

      const after = createBreak(db, "After January", "2027-02-01", "2027-02-28");
      addItem(db, after.id, sku.id, SYNTHETIC_TIER, 808);

      const sharedEnd = createBreak(db, "Shares January end", "2027-01-31", "2027-03-31");
      assert.throws(
        () => addItem(db, sharedEnd.id, sku.id, SYNTHETIC_TIER, 807),
        isOverlap,
      );

      const openEnded = createBreak(db, "Open-ended break", "2028-06-01", null);
      addItem(db, openEnded.id, sku.id, SYNTHETIC_TIER, 806);

      const overlappingOpen = createBreak(db, "Overlaps open end", "2028-07-01", "2028-07-31");
      assert.throws(
        () => addItem(db, overlappingOpen.id, sku.id, SYNTHETIC_TIER, 805),
        isOverlap,
      );

      const boundedBeforeOpen = createBreak(db, "Bounded before open", "2028-01-01", "2028-05-31");
      addItem(db, boundedBeforeOpen.id, sku.id, SYNTHETIC_TIER, 804);
    } finally {
      db.close();
      cleanup(dir);
    }
  });

  it("AC-4 accepts distinct tiers, SKUs, UOMs, and other price-list kinds", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const db = openTenant(dir, "northline");
    try {
      const sku = skuByCode(db, "SHARED-100");
      const otherSku = skuByCode(db, "NO-002");
      const company = companyByAccount(db, "B-200");

      const first = createBreak(db, "Tiered break A", "2026-01-01", "2026-12-31");
      addItem(db, first.id, sku.id, SYNTHETIC_TIER, 800);
      addItem(db, first.id, sku.id, OTHER_TIER, 790);

      const second = createBreak(db, "Tiered break B", "2026-01-01", "2026-12-31");
      addItem(db, second.id, sku.id, OTHER_TIER + 5000, 780);
      addItem(db, second.id, otherSku.id, SYNTHETIC_TIER, 770);
      addItem(db, second.id, sku.id, SYNTHETIC_TIER, 760, "BX");

      const list = createPriceList(db, systemClock(), {
        name: "Inactive extra list",
        kind: "list",
        effectiveFrom: "2026-01-01",
        effectiveTo: "2026-12-31",
        status: "inactive",
      }, null) as PriceList;
      addItem(db, list.id, sku.id, 1000, 750);

      const matchingListTier = createBreak(db, "Break matching list tier", "2026-01-01", "2026-12-31");
      addItem(db, matchingListTier.id, sku.id, 1000, 740);

      const contract = createPriceList(db, systemClock(), {
        name: "Matching contract tier",
        kind: "contract",
        companyId: company.id,
        effectiveFrom: "2026-01-01",
        effectiveTo: "2026-12-31",
      }, null) as PriceList;
      addItem(db, contract.id, sku.id, SYNTHETIC_TIER, 730);
    } finally {
      db.close();
      cleanup(dir);
    }
  });

  it("AC-5 allows self-updates, inactive writes, deactivation, and legacy resolution", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const db = openTenant(dir, "northline");
    try {
      const sku = skuByCode(db, "SHARED-100");
      const company = companyByAccount(db, "B-200");

      const live = createBreak(db, "Live break", "2026-01-01", "2026-12-31");
      addItem(db, live.id, sku.id, SYNTHETIC_TIER, 720);
      const renamed = updatePriceList(db, systemClock(), live.id, { name: "Renamed live break" }, null) as PriceList;
      assert.equal(renamed.name, "Renamed live break");
      addItem(db, live.id, sku.id, SYNTHETIC_TIER, 710);

      const inactive = createBreak(db, "Inactive conflict", "2026-01-01", "2026-12-31", "inactive");
      addItem(db, inactive.id, sku.id, SYNTHETIC_TIER, 700);

      updatePriceList(db, systemClock(), live.id, { status: "inactive" }, null);
      const replacement = createBreak(db, "Replacement break", "2026-01-01", "2026-12-31");
      addItem(db, replacement.id, sku.id, SYNTHETIC_TIER, 690);

      const legacyA = insertLegacyBreak(db, {
        name: "Legacy overlap A",
        skuId: sku.id,
        minQtyMilli: OTHER_TIER,
        unitPriceMinor: 501,
        effectiveFrom: "2026-01-01",
        effectiveTo: null,
      });
      const legacyB = insertLegacyBreak(db, {
        name: "Legacy overlap B",
        skuId: sku.id,
        minQtyMilli: OTHER_TIER,
        unitPriceMinor: 401,
        effectiveFrom: "2026-01-01",
        effectiveTo: null,
      });
      const resolved = resolvePrice(db, "USD", {
        companyId: company.id,
        skuId: sku.id,
        uomCode: "EA",
        qtyMilli: OTHER_TIER,
        date: "2026-06-01",
      });
      assert.equal(resolved.source, "quantity_break");
      if (resolved.source !== "price_unavailable") {
        const expectedId = legacyA < legacyB ? legacyA : legacyB;
        assert.equal(resolved.priceListId, expectedId);
        assert.equal(resolved.unitPriceMinor, expectedId === legacyA ? 501 : 401);
      }

      updatePriceList(db, systemClock(), legacyA, { status: "inactive" }, null);
      const afterDeactivate = resolvePrice(db, "USD", {
        companyId: company.id,
        skuId: sku.id,
        uomCode: "EA",
        qtyMilli: OTHER_TIER,
        date: "2026-06-01",
      });
      assert.equal(afterDeactivate.source, "quantity_break");
      if (afterDeactivate.source !== "price_unavailable") {
        assert.equal(afterDeactivate.priceListId, legacyB);
        assert.equal(afterDeactivate.unitPriceMinor, 401);
      }
    } finally {
      db.close();
      cleanup(dir);
    }
  });

  it("AC-6 returns 409 on conflicting API writes and isolates tenants", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const northlineAdmin = await apiLogin(app, "northline", "admin@northline.example.com");
      const harborAdmin = await apiLogin(app, "harbor", "admin@harbor.example.com");
      const northDb = openTenant(dir, "northline");
      const harborDb = openTenant(dir, "harbor");
      const northSku = skuByCode(northDb, "SHARED-100");
      const harborSku = skuByCode(harborDb, "SHARED-100");
      northDb.close();
      harborDb.close();

      const headers = { cookie: northlineAdmin.cookie, "x-csrf-token": northlineAdmin.csrf };
      const first = await app.inject({
        method: "POST",
        url: "/v1/t/northline/admin/price-lists",
        headers,
        payload: { name: "API break A", kind: "break", effectiveFrom: "2026-01-01", effectiveTo: "2026-12-31" },
      });
      assert.equal(first.statusCode, 200);
      const firstId = (first.json() as { id: string }).id;
      const firstItem = await app.inject({
        method: "POST",
        url: `/v1/t/northline/admin/price-lists/${firstId}/items`,
        headers,
        payload: { skuId: northSku.id, uomCode: "EA", minQtyMilli: SYNTHETIC_TIER, unitPriceMinor: 680 },
      });
      assert.equal(firstItem.statusCode, 200);

      const second = await app.inject({
        method: "POST",
        url: "/v1/t/northline/admin/price-lists",
        headers,
        payload: { name: "API break B", kind: "break", effectiveFrom: "2026-06-01", effectiveTo: "2026-08-31" },
      });
      assert.equal(second.statusCode, 200);
      const secondId = (second.json() as { id: string }).id;
      const conflictItem = await app.inject({
        method: "POST",
        url: `/v1/t/northline/admin/price-lists/${secondId}/items`,
        headers,
        payload: { skuId: northSku.id, uomCode: "EA", minQtyMilli: SYNTHETIC_TIER, unitPriceMinor: 670 },
      });
      assert.equal(conflictItem.statusCode, 409);
      const conflictItemBody = conflictItem.json() as { error: { code: string; message: string } };
      assert.equal(conflictItemBody.error.code, "price_overlap");
      assert.equal(typeof conflictItemBody.error.message, "string");
      assert.ok(conflictItemBody.error.message.length > 0);

      const later = await app.inject({
        method: "POST",
        url: "/v1/t/northline/admin/price-lists",
        headers,
        payload: { name: "API later break", kind: "break", effectiveFrom: "2027-01-01", effectiveTo: "2027-03-31" },
      });
      assert.equal(later.statusCode, 200);
      const laterId = (later.json() as { id: string }).id;
      const laterItem = await app.inject({
        method: "POST",
        url: `/v1/t/northline/admin/price-lists/${laterId}/items`,
        headers,
        payload: { skuId: northSku.id, uomCode: "EA", minQtyMilli: SYNTHETIC_TIER, unitPriceMinor: 660 },
      });
      assert.equal(laterItem.statusCode, 200);

      const distinct = await app.inject({
        method: "POST",
        url: `/v1/t/northline/admin/price-lists/${secondId}/items`,
        headers,
        payload: { skuId: northSku.id, uomCode: "EA", minQtyMilli: OTHER_TIER, unitPriceMinor: 650 },
      });
      assert.equal(distinct.statusCode, 200);

      const conflictPatch = await app.inject({
        method: "PATCH",
        url: `/v1/t/northline/admin/price-lists/${laterId}`,
        headers,
        payload: { effectiveFrom: "2026-12-01" },
      });
      assert.equal(conflictPatch.statusCode, 409);
      const conflictPatchBody = conflictPatch.json() as { error: { code: string; message: string } };
      assert.equal(conflictPatchBody.error.code, "price_overlap");
      assert.equal(typeof conflictPatchBody.error.message, "string");
      assert.ok(conflictPatchBody.error.message.length > 0);

      const harborHeaders = { cookie: harborAdmin.cookie, "x-csrf-token": harborAdmin.csrf };
      const harborList = await app.inject({
        method: "POST",
        url: "/v1/t/harbor/admin/price-lists",
        headers: harborHeaders,
        payload: { name: "Harbor break", kind: "break", effectiveFrom: "2026-01-01", effectiveTo: "2026-12-31" },
      });
      assert.equal(harborList.statusCode, 200);
      const harborId = (harborList.json() as { id: string }).id;
      const harborItem = await app.inject({
        method: "POST",
        url: `/v1/t/harbor/admin/price-lists/${harborId}/items`,
        headers: harborHeaders,
        payload: { skuId: harborSku.id, uomCode: "EA", minQtyMilli: SYNTHETIC_TIER, unitPriceMinor: 640 },
      });
      assert.equal(harborItem.statusCode, 200);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });

  it("AC-7 keeps list and contract overlap rejection", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const db = openTenant(dir, "northline");
    try {
      const sku = skuByCode(db, "SHARED-100");
      const company = companyByAccount(db, "A-100");

      assert.throws(
        () => createPriceList(db, systemClock(), {
          name: "Second list",
          kind: "list",
          effectiveFrom: "2020-01-01",
        }, null),
        (error: unknown) => error instanceof AppError && error.status === 409 && error.code === "price_overlap",
      );

      const overlapContract = createPriceList(db, systemClock(), {
        name: "Overlap contract",
        kind: "contract",
        companyId: company.id,
        effectiveFrom: "2020-01-01",
      }, null) as PriceList;
      assert.throws(
        () => addItem(db, overlapContract.id, sku.id, 1000, 1),
        (error: unknown) => error instanceof AppError && error.status === 409 && error.code === "price_overlap",
      );
    } finally {
      db.close();
      cleanup(dir);
    }
  });
});
