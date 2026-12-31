import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

describe("AC-12 lifecycle", () => {
  it("allows only specified transitions, stores quotes, and records status events", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const staff = await apiLogin(app, "northline", "staff@northline.example.com");
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const other = await apiLogin(app, "northline", "buyer3@northline.example.com");
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const order = db.get<{ id: string }>("SELECT id FROM orders WHERE kind = 'order' LIMIT 1")!;
      const rfq = db.get<{ id: string; }>("SELECT id FROM orders WHERE kind = 'rfq' LIMIT 1")!;
      const line = db.get<{ id: string }>("SELECT id FROM order_lines WHERE order_id = ?", [rfq.id])!;
      db.close();

      const bad = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${order.id}/status`,
        headers: { cookie: staff.cookie, "x-csrf-token": staff.csrf },
        payload: { status: "quoted" },
      });
      assert.equal(bad.statusCode, 409);

      const ack = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${order.id}/status`,
        headers: { cookie: staff.cookie, "x-csrf-token": staff.csrf },
        payload: { status: "acknowledged", note: "ok" },
      });
      assert.equal(ack.statusCode, 200);

      const quote = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${rfq.id}/quote`,
        headers: { cookie: staff.cookie, "x-csrf-token": staff.csrf },
        payload: { lines: [{ lineId: line.id, quotedUnitPriceMinor: 850 }], quoteNote: "Quoted" },
      });
      assert.equal(quote.statusCode, 200);
      const quoted = quote.json() as { status: string; quoted_total_minor: number; events: unknown[] };
      assert.equal(quoted.status, "quoted");
      assert.equal(quoted.quoted_total_minor, 850);
      assert.ok(quoted.events.length >= 2);

      const stolen = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${rfq.id}/quote-response`,
        headers: { cookie: other.cookie, "x-csrf-token": other.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(stolen.statusCode, 404);

      const accept = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${rfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(accept.statusCode, 200);
      assert.equal((accept.json() as { status: string }).status, "accepted");
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
