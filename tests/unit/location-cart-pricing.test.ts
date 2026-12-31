import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, cookieFrom, seedDemo, startApp, tempDir, TEST_PASSWORD } from "./helpers.js";

type CartLine = {
  id: string;
  sku: string;
  qtyMilli: number;
  unitPriceMinor: number | null;
  lineTotalMinor: number | null;
  priceSource: string;
  priceListId: string | null;
};

type CartBody = {
  locationId: string | null;
  submissionToken: string;
  lines: CartLine[];
  subtotalMinor: number;
  currency: string;
};

type OrderBody = {
  id: string;
  location_id: string;
  subtotal_minor: number;
  lines: {
    sku_snapshot: string;
    qty_milli: number;
    unit_price_minor: number | null;
    line_total_minor: number | null;
    price_source: string | null;
    price_list_id: string | null;
  }[];
};

function openTenant(dir: string, slug: string) {
  const platform = openPlatformDb(dir);
  const tenant = getTenantBySlug(platform, slug)!;
  platform.close();
  return migrateTenantDb(dir, tenant.id);
}

function csrfFrom(html: string): string {
  const match = html.match(/name="_csrf" value="([^"]+)"/);
  if (!match?.[1]) throw new Error("missing csrf");
  return match[1];
}

async function webLogin(app: Awaited<ReturnType<typeof startApp>>, slug: string, email: string) {
  const response = await app.inject({
    method: "POST",
    url: `/t/${slug}/login`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ email, password: TEST_PASSWORD }).toString(),
  });
  assert.equal(response.statusCode, 302);
  return cookieFrom(response, slug);
}

async function addLine(
  app: Awaited<ReturnType<typeof startApp>>,
  cookie: string,
  csrf: string,
  skuId: string,
  qty: string,
) {
  const response = await app.inject({
    method: "POST",
    url: "/v1/t/northline/cart/lines",
    headers: { cookie, "x-csrf-token": csrf },
    payload: { skuId, uomCode: "EA", qty },
  });
  assert.equal(response.statusCode, 200);
  return response.json() as CartBody;
}

async function getCart(app: Awaited<ReturnType<typeof startApp>>, cookie: string) {
  const response = await app.inject({ method: "GET", url: "/v1/t/northline/cart", headers: { cookie } });
  assert.equal(response.statusCode, 200);
  return response.json() as CartBody;
}

async function putLocation(
  app: Awaited<ReturnType<typeof startApp>>,
  cookie: string,
  csrf: string,
  locationId: unknown,
) {
  return app.inject({
    method: "PUT",
    url: "/v1/t/northline/cart/location",
    headers: { cookie, "x-csrf-token": csrf },
    payload: { locationId },
  });
}

describe("AC-1 location cart pricing matches submitted order", () => {
  it("prices SHARED-100 without a location at 905 and with Alpha Job Site at 825, then snapshots the same values", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const db = openTenant(dir, "northline");
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      const fallbackSku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'NO-009'")!;
      const job = db.get<{ id: string }>("SELECT id FROM company_locations WHERE name = 'Alpha Job Site'")!;
      const locList = db.get<{ id: string }>("SELECT id FROM price_lists WHERE name = 'Company A job-site contract'")!;
      db.close();

      await addLine(app, buyer.cookie, buyer.csrf, sku.id, "1");
      const unpricedLocation = await getCart(app, buyer.cookie);
      assert.equal(unpricedLocation.locationId, null);
      assert.equal(unpricedLocation.lines[0]?.unitPriceMinor, 905);
      assert.equal(unpricedLocation.subtotalMinor, 905);

      const saved = await putLocation(app, buyer.cookie, buyer.csrf, job.id);
      assert.equal(saved.statusCode, 200);
      const savedCart = saved.json() as CartBody;
      assert.equal(savedCart.locationId, job.id);
      assert.equal(savedCart.lines[0]?.unitPriceMinor, 825);
      assert.equal(savedCart.lines[0]?.lineTotalMinor, 825);
      assert.equal(savedCart.lines[0]?.priceSource, "contract");
      assert.equal(savedCart.lines[0]?.priceListId, locList.id);
      assert.equal(savedCart.subtotalMinor, 825);

      const reread = await getCart(app, buyer.cookie);
      assert.equal(reread.locationId, job.id);
      assert.equal(reread.lines[0]?.unitPriceMinor, 825);
      assert.equal(reread.lines[0]?.lineTotalMinor, 825);
      assert.equal(reread.subtotalMinor, 825);
      assert.equal(reread.lines[0]?.priceListId, locList.id);

      const order = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: {
          kind: "order",
          poNumber: "PO-LOC-1",
          locationId: job.id,
          paymentTermsCode: "NET_30",
          submissionToken: reread.submissionToken,
        },
      });
      assert.equal(order.statusCode, 200);
      const created = order.json() as OrderBody;
      assert.equal(created.location_id, job.id);
      assert.equal(created.lines[0]?.unit_price_minor, 825);
      assert.equal(created.lines[0]?.line_total_minor, 825);
      assert.equal(created.lines[0]?.price_source, "contract");
      assert.equal(created.lines[0]?.price_list_id, locList.id);
      assert.equal(created.subtotal_minor, 825);

      await addLine(app, buyer.cookie, buyer.csrf, sku.id, "2");
      await addLine(app, buyer.cookie, buyer.csrf, fallbackSku.id, "1");
      const multiSaved = await putLocation(app, buyer.cookie, buyer.csrf, job.id);
      assert.equal(multiSaved.statusCode, 200);
      const multi = multiSaved.json() as CartBody;
      const shared = multi.lines.find((line) => line.sku === "SHARED-100")!;
      const fallback = multi.lines.find((line) => line.sku === "NO-009")!;
      assert.equal(shared.qtyMilli, 2000);
      assert.equal(shared.unitPriceMinor, 825);
      assert.equal(shared.lineTotalMinor, 1650);
      assert.equal(shared.priceSource, "contract");
      assert.equal(shared.priceListId, locList.id);
      assert.equal(fallback.unitPriceMinor, 1225);
      assert.equal(fallback.lineTotalMinor, 1225);
      assert.equal(fallback.priceSource, "list");
      assert.equal(multi.subtotalMinor, 2875);

      const multiOrder = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: {
          kind: "order",
          poNumber: "PO-LOC-2",
          locationId: job.id,
          paymentTermsCode: "NET_30",
          submissionToken: multi.submissionToken,
        },
      });
      assert.equal(multiOrder.statusCode, 200);
      const multiCreated = multiOrder.json() as OrderBody;
      const orderShared = multiCreated.lines.find((line) => line.sku_snapshot === "SHARED-100")!;
      const orderFallback = multiCreated.lines.find((line) => line.sku_snapshot === "NO-009")!;
      assert.equal(orderShared.unit_price_minor, shared.unitPriceMinor);
      assert.equal(orderShared.line_total_minor, shared.lineTotalMinor);
      assert.equal(orderShared.price_source, shared.priceSource);
      assert.equal(orderShared.price_list_id, shared.priceListId);
      assert.equal(orderFallback.unit_price_minor, fallback.unitPriceMinor);
      assert.equal(orderFallback.line_total_minor, fallback.lineTotalMinor);
      assert.equal(orderFallback.price_source, fallback.priceSource);
      assert.equal(multiCreated.subtotal_minor, multi.subtotalMinor);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});

describe("AC-2 switching location, quantity, and submission reset", () => {
  it("reprices Alpha Branch at 905, keeps the saved location across line edits, and clears it after submit", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const db = openTenant(dir, "northline");
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      const job = db.get<{ id: string }>("SELECT id FROM company_locations WHERE name = 'Alpha Job Site'")!;
      const branch = db.get<{ id: string }>("SELECT id FROM company_locations WHERE name = 'Alpha Branch'")!;
      db.close();

      const added = await addLine(app, buyer.cookie, buyer.csrf, sku.id, "1");
      const token = added.submissionToken;
      const lineId = added.lines[0]!.id;
      const jobCart = (await putLocation(app, buyer.cookie, buyer.csrf, job.id)).json() as CartBody;
      assert.equal(jobCart.locationId, job.id);
      assert.equal(jobCart.lines[0]?.unitPriceMinor, 825);
      assert.equal(jobCart.submissionToken, token);
      assert.equal(jobCart.lines[0]?.id, lineId);

      const branchSaved = await putLocation(app, buyer.cookie, buyer.csrf, branch.id);
      assert.equal(branchSaved.statusCode, 200);
      const branchCart = branchSaved.json() as CartBody;
      assert.equal(branchCart.locationId, branch.id);
      assert.equal(branchCart.lines[0]?.unitPriceMinor, 905);
      assert.equal(branchCart.subtotalMinor, 905);
      assert.equal(branchCart.submissionToken, token);
      assert.equal(branchCart.lines.length, 1);

      const branchOrder = await app.inject({
        method: "POST",
        url: "/v1/t/northline/checkout/submit",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: {
          kind: "order",
          poNumber: "PO-BR-1",
          locationId: branch.id,
          paymentTermsCode: "NET_30",
          submissionToken: branchCart.submissionToken,
        },
      });
      assert.equal(branchOrder.statusCode, 200);
      const created = branchOrder.json() as OrderBody;
      assert.equal(created.lines[0]?.unit_price_minor, 905);
      assert.equal(created.subtotal_minor, 905);

      const afterSubmit = await getCart(app, buyer.cookie);
      assert.equal(afterSubmit.locationId, null);
      assert.equal(afterSubmit.lines.length, 0);

      const again = await addLine(app, buyer.cookie, buyer.csrf, sku.id, "1");
      await putLocation(app, buyer.cookie, buyer.csrf, job.id);
      const beforeQty = await getCart(app, buyer.cookie);
      const patched = await app.inject({
        method: "PATCH",
        url: `/v1/t/northline/cart/lines/${again.lines[0]!.id}`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { qty: "2" },
      });
      assert.equal(patched.statusCode, 200);
      const afterQty = patched.json() as CartBody;
      assert.equal(afterQty.locationId, job.id);
      assert.equal(afterQty.lines[0]?.qtyMilli, 2000);
      assert.equal(afterQty.lines[0]?.unitPriceMinor, 825);
      assert.equal(afterQty.lines[0]?.lineTotalMinor, 1650);
      assert.equal(afterQty.subtotalMinor, 1650);
      assert.equal(afterQty.submissionToken, beforeQty.submissionToken);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});

describe("AC-3 invalid location and authorization", () => {
  it("rejects bad locations and unauthorized callers without changing the saved selection", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const admin = await apiLogin(app, "northline", "admin@northline.example.com");
      const db = openTenant(dir, "northline");
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      const job = db.get<{ id: string }>("SELECT id FROM company_locations WHERE name = 'Alpha Job Site'")!;
      const otherCompany = db.get<{ id: string }>("SELECT id FROM company_locations WHERE name = 'Beta Branch'")!;
      db.close();
      const harborDb = openTenant(dir, "harbor");
      const harborLoc = harborDb.get<{ id: string }>("SELECT id FROM company_locations WHERE name = 'Alpha Job Site'")!;
      harborDb.close();

      const added = await addLine(app, buyer.cookie, buyer.csrf, sku.id, "1");
      await putLocation(app, buyer.cookie, buyer.csrf, job.id);
      const baseline = await getCart(app, buyer.cookie);

      const invalidPayloads: unknown[] = [undefined, "", 12, "missing-location", otherCompany.id, harborLoc.id];
      for (const locationId of invalidPayloads) {
        const response = await app.inject({
          method: "PUT",
          url: "/v1/t/northline/cart/location",
          headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
          payload: locationId === undefined ? {} : { locationId },
        });
        assert.equal(response.statusCode, 400, String(locationId));
        assert.equal((response.json() as { error: { code: string } }).error.code, "invalid_location");
      }

      const inactiveDb = openTenant(dir, "northline");
      inactiveDb.run("UPDATE company_locations SET status = 'inactive' WHERE id = ?", [job.id]);
      inactiveDb.close();
      const inactive = await putLocation(app, buyer.cookie, buyer.csrf, job.id);
      assert.equal(inactive.statusCode, 400);
      assert.equal((inactive.json() as { error: { code: string } }).error.code, "invalid_location");

      const restoreDb = openTenant(dir, "northline");
      restoreDb.run("UPDATE company_locations SET status = 'active' WHERE id = ?", [job.id]);
      restoreDb.close();
      await putLocation(app, buyer.cookie, buyer.csrf, job.id);

      const anon = await app.inject({
        method: "PUT",
        url: "/v1/t/northline/cart/location",
        payload: { locationId: job.id },
      });
      assert.equal(anon.statusCode, 401);

      const staff = await putLocation(app, admin.cookie, admin.csrf, job.id);
      assert.equal(staff.statusCode, 403);

      const cross = await app.inject({
        method: "PUT",
        url: "/v1/t/harbor/cart/location",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { locationId: harborLoc.id },
      });
      assert.equal(cross.statusCode, 401);

      const missingCsrf = await app.inject({
        method: "PUT",
        url: "/v1/t/northline/cart/location",
        headers: { cookie: buyer.cookie },
        payload: { locationId: job.id },
      });
      assert.equal(missingCsrf.statusCode, 403);

      const badCsrf = await app.inject({
        method: "PUT",
        url: "/v1/t/northline/cart/location",
        headers: { cookie: buyer.cookie, "x-csrf-token": "wrong-csrf-token" },
        payload: { locationId: job.id },
      });
      assert.equal(badCsrf.statusCode, 403);

      const unchanged = await getCart(app, buyer.cookie);
      assert.equal(unchanged.locationId, job.id);
      assert.equal(unchanged.lines.length, baseline.lines.length);
      assert.equal(unchanged.lines[0]?.id, added.lines[0]?.id);
      assert.equal(unchanged.lines[0]?.qtyMilli, 1000);
      assert.equal(unchanged.submissionToken, baseline.submissionToken);

      const deactivate = openTenant(dir, "northline");
      deactivate.run("UPDATE company_locations SET status = 'inactive' WHERE id = ?", [job.id]);
      deactivate.close();
      const fallback = await getCart(app, buyer.cookie);
      assert.equal(fallback.locationId, null);
      assert.equal(fallback.lines[0]?.unitPriceMinor, 905);
      assert.equal(fallback.subtotalMinor, 905);

      const stored = openTenant(dir, "northline");
      const cartRow = stored.get<{ location_id: string | null }>(
        "SELECT location_id FROM carts WHERE user_id = (SELECT id FROM users WHERE email = 'buyer1@northline.example.com')",
      )!;
      assert.equal(cartRow.location_id, job.id);
      stored.close();
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});

describe("AC-4 web cart, checkout, and review location pricing", () => {
  it("saves ship-to on cart, checkout, and review, and rejects invalid web locations", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const cookie = await webLogin(app, "northline", "buyer1@northline.example.com");
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const db = openTenant(dir, "northline");
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      const job = db.get<{ id: string }>("SELECT id FROM company_locations WHERE name = 'Alpha Job Site'")!;
      const branch = db.get<{ id: string }>("SELECT id FROM company_locations WHERE name = 'Alpha Branch'")!;
      const otherCompany = db.get<{ id: string; name: string }>("SELECT id, name FROM company_locations WHERE name = 'Beta Branch'")!;
      db.close();

      await addLine(app, buyer.cookie, buyer.csrf, sku.id, "1");
      const cartPage = await app.inject({ method: "GET", url: "/t/northline/cart", headers: { cookie } });
      assert.equal(cartPage.statusCode, 200);
      assert.match(cartPage.body, /Select a ship-to location/);
      assert.match(cartPage.body, /USD 9\.05/);
      const csrf = csrfFrom(cartPage.body);

      const missingCsrf = await app.inject({
        method: "POST",
        url: "/t/northline/cart/location",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({ locationId: job.id }).toString(),
      });
      assert.equal(missingCsrf.statusCode, 403);

      const invalidCart = await app.inject({
        method: "POST",
        url: "/t/northline/cart/location",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({ _csrf: csrf, locationId: otherCompany.id }).toString(),
      });
      assert.equal(invalidCart.statusCode, 400);
      assert.match(invalidCart.body, /Ship to must be an active location of your company/);
      assert.equal((await getCart(app, buyer.cookie)).locationId, null);

      const emptyCart = await app.inject({
        method: "POST",
        url: "/t/northline/cart/location",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({ _csrf: csrf, locationId: "" }).toString(),
      });
      assert.equal(emptyCart.statusCode, 400);

      const saved = await app.inject({
        method: "POST",
        url: "/t/northline/cart/location",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({ _csrf: csrf, locationId: job.id }).toString(),
      });
      assert.equal(saved.statusCode, 302);
      assert.equal(saved.headers.location, "/t/northline/cart");

      const repricedCart = await app.inject({ method: "GET", url: "/t/northline/cart", headers: { cookie } });
      assert.match(repricedCart.body, /USD 8\.25/);
      assert.match(repricedCart.body, /Contract price/);
      assert.doesNotMatch(repricedCart.body, /Select a ship-to location/);

      const checkout = await app.inject({ method: "GET", url: "/t/northline/checkout", headers: { cookie } });
      assert.equal(checkout.statusCode, 200);
      assert.match(checkout.body, new RegExp(`value="${job.id}" selected`));
      assert.match(checkout.body, /USD 8\.25/);
      assert.equal((await getCart(app, buyer.cookie)).locationId, job.id);

      const reviewBranch = await app.inject({
        method: "POST",
        url: "/t/northline/checkout/review",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({
          _csrf: csrf,
          kind: "order",
          poNumber: "PO-WEB-1",
          locationId: branch.id,
          paymentTermsCode: "NET_30",
        }).toString(),
      });
      assert.equal(reviewBranch.statusCode, 200);
      assert.match(reviewBranch.body, /USD 9\.05/);
      assert.match(reviewBranch.body, /Alpha Branch/);
      assert.equal((await getCart(app, buyer.cookie)).locationId, branch.id);

      const reviewJob = await app.inject({
        method: "POST",
        url: "/t/northline/checkout/review",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({
          _csrf: csrf,
          kind: "order",
          poNumber: "PO-WEB-1",
          locationId: job.id,
          paymentTermsCode: "NET_30",
        }).toString(),
      });
      assert.equal(reviewJob.statusCode, 200);
      assert.match(reviewJob.body, /USD 8\.25 · Contract price/);
      assert.match(reviewJob.body, /Subtotal: USD 8\.25/);
      assert.match(reviewJob.body, /Unit price/);
      assert.match(reviewJob.body, /Line total/);
      const tokenMatch = reviewJob.body.match(/name="submissionToken" value="([^"]+)"/);
      assert.ok(tokenMatch?.[1]);

      const submitted = await app.inject({
        method: "POST",
        url: "/t/northline/checkout/submit",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({
          _csrf: csrf,
          kind: "order",
          poNumber: "PO-WEB-1",
          locationId: job.id,
          paymentTermsCode: "NET_30",
          submissionToken: tokenMatch![1]!,
        }).toString(),
      });
      assert.equal(submitted.statusCode, 302);
      const orderPath = String(submitted.headers.location);
      const orderPage = await app.inject({ method: "GET", url: orderPath, headers: { cookie } });
      assert.equal(orderPage.statusCode, 200);
      assert.match(orderPage.body, /USD 8\.25/);

      await addLine(app, buyer.cookie, buyer.csrf, sku.id, "1");
      await putLocation(app, buyer.cookie, buyer.csrf, job.id);
      const invalidReview = await app.inject({
        method: "POST",
        url: "/t/northline/checkout/review",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({
          _csrf: csrf,
          kind: "order",
          poNumber: "PO-WEB-BAD",
          locationId: otherCompany.id,
          paymentTermsCode: "NET_30",
        }).toString(),
      });
      assert.equal(invalidReview.statusCode, 200);
      assert.match(invalidReview.body, /role="alert"/);
      assert.match(invalidReview.body, /Ship to must be an active location of your company/);
      assert.doesNotMatch(invalidReview.body, /Beta Branch/);
      assert.equal((await getCart(app, buyer.cookie)).locationId, job.id);
      const badToken = invalidReview.body.match(/name="submissionToken" value="([^"]+)"/);
      const badSubmit = await app.inject({
        method: "POST",
        url: "/t/northline/checkout/submit",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({
          _csrf: csrf,
          kind: "order",
          poNumber: "PO-WEB-BAD",
          locationId: otherCompany.id,
          paymentTermsCode: "NET_30",
          submissionToken: badToken![1]!,
        }).toString(),
      });
      assert.equal(badSubmit.statusCode, 400);
      assert.match(badSubmit.body, /Ship to must be an active location of your company/);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
