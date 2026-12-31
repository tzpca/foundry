import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { apiLogin, cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

describe("AC-10 quick order", () => {
  it("parses typed rows, paste, and CSV, reports statuses, enforces limits, and adds only ok rows", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const preview = await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/quick-order/preview",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: {
          text: "part_number,quantity,uom\nSHARED-100,1,EA\nNO-SUCH,1,EA\nSHARED-100,abc,EA\nSHARED-100,1,ZZ\nNO-026,1,EA",
        },
      });
      assert.equal(preview.statusCode, 200);
      const rows = (preview.json() as { rows: { status: string }[] }).rows;
      assert.equal(rows[0]?.status, "ok");
      assert.equal(rows[1]?.status, "unknown_part_number");
      assert.equal(rows[2]?.status, "invalid_quantity");
      assert.equal(rows[3]?.status, "invalid_uom");
      assert.equal(rows[4]?.status, "discontinued");

      const paste = await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/quick-order/preview",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { text: "SHARED-100\t2\tEA\nNO-002;1;EA" },
      });
      assert.equal((paste.json() as { rows: { status: string }[] }).rows.every((row) => row.status === "ok"), true);

      const csv = await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/quick-order/preview",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf, "content-type": "text/csv" },
        payload: "part_number,quantity\nSHARED-100,1\n",
      });
      assert.equal(csv.statusCode, 200);

      const tooMany = await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/quick-order/preview",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { rows: Array.from({ length: 201 }, () => ({ partNumber: "SHARED-100", quantity: "1" })) },
      });
      assert.equal(tooMany.statusCode, 400);

      const added = await app.inject({
        method: "POST",
        url: "/v1/t/northline/cart/quick-order/add",
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { rows: [{ partNumber: "SHARED-100", quantity: "1", uom: "EA" }, { partNumber: "NOPE", quantity: "1" }] },
      });
      assert.equal(added.statusCode, 200);
      assert.equal((added.json() as { added: number }).added, 1);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
