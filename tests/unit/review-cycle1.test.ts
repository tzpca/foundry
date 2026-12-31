import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

describe("Cycle 1 review blockers", () => {
  it("rejects fractional minor units, thousandths, and binary-float quantities", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const admin = await apiLogin(app, "northline", "admin@northline.example.com");
      const staff = await apiLogin(app, "northline", "staff@northline.example.com");
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      const list = db.get<{ id: string }>("SELECT id FROM price_lists WHERE kind = 'list'")!;
      const rfq = db.get<{ id: string }>("SELECT id FROM orders WHERE kind = 'rfq' LIMIT 1")!;
      const line = db.get<{ id: string }>("SELECT id FROM order_lines WHERE order_id = ?", [rfq.id])!;
      db.close();

      const price = await app.inject({
        method: "POST",
        url: `/v1/t/northline/admin/price-lists/${list.id}/items`,
        headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
        payload: { skuId: sku.id, uomCode: "EA", minQtyMilli: 1000, unitPriceMinor: 12.5 },
      });
      assert.equal(price.statusCode, 400);

      const uom = await app.inject({
        method: "POST",
        url: `/v1/t/northline/admin/skus/${sku.id}/uoms`,
        headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
        payload: { uomCode: "BX", factorToBaseMilli: 10.5, sellable: true, minQtyMilli: 1000, qtyIncrementMilli: 1000 },
      });
      assert.equal(uom.statusCode, 400);

      const quote = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${rfq.id}/quote`,
        headers: { cookie: staff.cookie, "x-csrf-token": staff.csrf },
        payload: { lines: [{ lineId: line.id, quotedUnitPriceMinor: 10.5 }] },
      });
      assert.equal(quote.statusCode, 400);

      const qty = await app.inject({
        method: "POST",
        url: "/v1/t/northline/pricing/resolve",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { skuId: sku.id, uomCode: "EA", qty: 1.5 },
      });
      assert.equal(qty.statusCode, 400);

      const qtyText = await app.inject({
        method: "POST",
        url: "/v1/t/northline/pricing/resolve",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { skuId: sku.id, uomCode: "EA", qty: "1.5" },
      });
      assert.equal(qtyText.statusCode, 200);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });

  it("does not persist a partial RFQ quote when a line is missing", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const staff = await apiLogin(app, "northline", "staff@northline.example.com");
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      const location = db.get<{ id: string }>("SELECT id FROM company_locations WHERE code = 'BR1' LIMIT 1")!;
      db.close();

      await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/lines",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { skuId: sku.id, uomCode: "EA", qty: "1" },
      });
      await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/lines",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { skuId: sku.id, uomCode: "BX", qty: "1" },
      });
      const cart = await app.inject({ method: "GET", url: "/v1/t/northline/cart", headers: { cookie: buyer.cookie } });
      const token = (cart.json() as { submissionToken: string }).submissionToken;
      const rfq = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { kind: "rfq", locationId: location.id, submissionToken: token },
      });
      assert.equal(rfq.statusCode, 200);
      const created = rfq.json() as { id: string; lines: { id: string }[] };
      assert.equal(created.lines.length, 2);

      const partial = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${created.id}/quote`,
        headers: { cookie: staff.cookie, "x-csrf-token": staff.csrf },
        payload: { lines: [{ lineId: created.lines[0]!.id, quotedUnitPriceMinor: 555 }] },
      });
      assert.equal(partial.statusCode, 400);

      const after = await app.inject({
        method: "GET",
        url: `/v1/t/northline/orders/${created.id}`,
        headers: { cookie: staff.cookie },
      });
      const body = after.json() as { status: string; lines: { quoted_unit_price_minor: number | null }[] };
      assert.equal(body.status, "submitted");
      assert.equal(body.lines.every((line) => line.quoted_unit_price_minor === null), true);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });

  it("enforces the 200-row and 1 MiB quick-order limits on API and returns 400 for oversized CSV", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const tooMany = await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/quick-order/preview",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { rows: Array.from({ length: 201 }, () => ({ partNumber: "SHARED-100", quantity: "1" })) },
      });
      assert.equal(tooMany.statusCode, 400);

      const huge = `part_number,quantity,uom\n${"SHARED-100,1,EA\n".repeat(80000)}`;
      assert.ok(Buffer.byteLength(huge) > 1024 * 1024);
      const oversized = await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/quick-order/preview",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf, "content-type": "text/csv" },
        payload: huge,
      });
      assert.equal(oversized.statusCode, 400);
      assert.notEqual(oversized.statusCode, 500);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
