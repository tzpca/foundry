import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

describe("AC-11 submission", () => {
  it("validates checkout, snapshots prices, rejects unavailable order lines, and blocks token reuse", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const location = db.get<{ id: string }>("SELECT id FROM company_locations WHERE code = 'BR1' AND company_id = (SELECT company_id FROM users WHERE email = 'buyer1@northline.example.com')")!;
      const otherLoc = db.get<{ id: string }>("SELECT id FROM company_locations WHERE company_id = (SELECT id FROM companies WHERE account_number = 'B-200') LIMIT 1")!;
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      db.close();

      await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/lines",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { skuId: sku.id, uomCode: "EA", qty: "1" },
      });
      const cart = await app.inject({ method: "GET", url: "/v1/t/northline/cart", headers: { cookie: buyer.cookie } });
      const token = (cart.json() as { submissionToken: string }).submissionToken;

      const missingPo = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { kind: "order", locationId: location.id, paymentTermsCode: "NET_30", submissionToken: token },
      });
      assert.equal(missingPo.statusCode, 400);

      const badLoc = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { kind: "order", poNumber: "PO-1", locationId: otherLoc.id, paymentTermsCode: "NET_30", submissionToken: token },
      });
      assert.equal(badLoc.statusCode, 400);

      const badTerms = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { kind: "order", poNumber: "PO-1", locationId: location.id, paymentTermsCode: "NET_60", submissionToken: token },
      });
      assert.equal(badTerms.statusCode, 400);

      const order = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { kind: "order", poNumber: "PO-1", locationId: location.id, paymentTermsCode: "NET_30", submissionToken: token },
      });
      assert.equal(order.statusCode, 200);
      const created = order.json() as { number: string; lines: { price_source: string; unit_price_minor: number }[] };
      assert.match(created.number, /^SO-/);
      assert.ok(created.lines[0]?.price_source);
      assert.equal(typeof created.lines[0]?.unit_price_minor, "number");

      const reuse = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { kind: "order", poNumber: "PO-2", locationId: location.id, paymentTermsCode: "NET_30", submissionToken: token },
      });
      assert.equal(reuse.statusCode, 409);

      const empty = await app.inject({ method: "GET", url: "/v1/t/northline/cart", headers: { cookie: buyer.cookie } });
      assert.equal((empty.json() as { lines: unknown[] }).lines.length, 0);

      await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/lines",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { skuId: sku.id, uomCode: "CS", qty: "1" },
      });
      const cart2 = await app.inject({ method: "GET", url: "/v1/t/northline/cart", headers: { cookie: buyer.cookie } });
      const token2 = (cart2.json() as { submissionToken: string }).submissionToken;
      const rejectOrder = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { kind: "order", poNumber: "PO-3", locationId: location.id, paymentTermsCode: "NET_30", submissionToken: token2 },
      });
      assert.equal(rejectOrder.statusCode, 409);
      const rfq = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { kind: "rfq", locationId: location.id, submissionToken: token2 },
      });
      assert.equal(rfq.statusCode, 200);
      assert.match((rfq.json() as { number: string }).number, /^RFQ-/);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
