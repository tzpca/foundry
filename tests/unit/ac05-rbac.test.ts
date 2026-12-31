import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

describe("AC-5 RBAC", () => {
  it("enforces unauthenticated 401, role 403, staff read-only admin, and buyer company isolation", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const anon = await app.inject({ method: "GET", url: "/v1/t/northline/catalog/skus" });
      assert.equal(anon.statusCode, 401);

      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const staff = await apiLogin(app, "northline", "staff@northline.example.com");
      const admin = await apiLogin(app, "northline", "admin@northline.example.com");

      const buyerAdmin = await app.inject({ method: "GET", url: "/v1/t/northline/admin/companies", headers: { cookie: buyer.cookie } });
      assert.equal(buyerAdmin.statusCode, 403);

      const staffWrite = await app.inject({
        method: "POST",
        url: "/v1/t/northline/admin/companies",
        headers: { cookie: staff.cookie, "x-csrf-token": staff.csrf },
        payload: { accountNumber: "Z-1", name: "Nope" },
      });
      assert.equal(staffWrite.statusCode, 403);

      const staffRead = await app.inject({ method: "GET", url: "/v1/t/northline/admin/companies", headers: { cookie: staff.cookie } });
      assert.equal(staffRead.statusCode, 200);

      const staffAudit = await app.inject({ method: "GET", url: "/v1/t/northline/admin/audit-events", headers: { cookie: staff.cookie } });
      assert.equal(staffAudit.statusCode, 403);
      const adminAudit = await app.inject({ method: "GET", url: "/v1/t/northline/admin/audit-events", headers: { cookie: admin.cookie } });
      assert.equal(adminAudit.statusCode, 200);

      const buyerCartAdmin = await app.inject({ method: "GET", url: "/v1/t/northline/cart", headers: { cookie: admin.cookie } });
      assert.equal(buyerCartAdmin.statusCode, 403);

      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const otherCompany = db.get<{ id: string }>("SELECT id FROM companies WHERE account_number = 'B-200'")!;
      const otherOrder = db.get<{ id: string }>("SELECT id FROM orders LIMIT 1")!;
      const otherBuyer = await apiLogin(app, "northline", "buyer3@northline.example.com");
      const peek = await app.inject({ method: "GET", url: `/v1/t/northline/orders/${otherOrder.id}`, headers: { cookie: otherBuyer.cookie } });
      assert.equal(peek.statusCode, 404);
      const lookup = await app.inject({
        method: "GET",
        url: "/v1/t/northline/catalog/lookup?partNumber=CUST-SHARED-9",
        headers: { cookie: otherBuyer.cookie },
      });
      assert.equal((lookup.json() as { status: string }).status, "unknown_part_number");
      const price = await app.inject({
        method: "POST",
        url: "/v1/t/northline/pricing/resolve",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { skuId: db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!.id, uomCode: "EA", qty: "1", companyId: otherCompany.id },
      });
      assert.equal(price.statusCode, 404);
      db.close();
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
