import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { saveDocument } from "../../src/modules/catalog/documents.js";
import { tenantFilesRoot } from "../../src/db/paths.js";
import { systemClock } from "../../src/clock.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { AppError } from "../../src/errors.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { apiLogin, cleanup, seedDemo, startApp, tempDir } from "./helpers.js";
import { minimalPdf } from "../../seed/pdf.js";

describe("AC-13 documents", () => {
  it("accepts allowed files, rejects bad files, stores random keys, and requires a same-tenant session", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
      const saved = saveDocument(db, systemClock(), tenantFilesRoot(dir, tenant.id), {
        skuId: sku.id,
        kind: "spec_sheet",
        title: "Spec",
        filename: "spec.pdf",
        bytes: minimalPdf("Spec"),
        actorUserId: null,
      });
      assert.match(String(saved!.storage_key), /^[a-f0-9]{32}\.pdf$/);
      assert.equal(existsSync(join(tenantFilesRoot(dir, tenant.id), String(saved!.storage_key))), true);
      assert.throws(
        () => saveDocument(db, systemClock(), tenantFilesRoot(dir, tenant.id), {
          skuId: sku.id, kind: "other", title: "x", filename: "x.exe", bytes: Buffer.from("MZ"), actorUserId: null,
        }),
        (error: unknown) => error instanceof AppError && error.code === "disallowed_file",
      );
      assert.throws(
        () => saveDocument(db, systemClock(), tenantFilesRoot(dir, tenant.id), {
          skuId: sku.id, kind: "other", title: "x", filename: "x.pdf", bytes: Buffer.from("not-a-pdf"), actorUserId: null,
        }),
        (error: unknown) => error instanceof AppError && error.code === "mismatched_file",
      );
      const huge = Buffer.alloc(20 * 1024 * 1024 + 1, 1);
      huge.write("%PDF");
      assert.throws(
        () => saveDocument(db, systemClock(), tenantFilesRoot(dir, tenant.id), {
          skuId: sku.id, kind: "other", title: "x", filename: "x.pdf", bytes: huge, actorUserId: null,
        }),
        (error: unknown) => error instanceof AppError && error.code === "file_too_large",
      );
      const doc = db.get<{ id: string }>("SELECT id FROM sku_documents LIMIT 1")!;
      db.close();

      const anon = await app.inject({ method: "GET", url: `/v1/t/northline/catalog/documents/${doc.id}` });
      assert.equal(anon.statusCode, 401);
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const ok = await app.inject({ method: "GET", url: `/v1/t/northline/catalog/documents/${doc.id}`, headers: { cookie: buyer.cookie } });
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.headers["x-content-type-options"], "nosniff");
      const harbor = await apiLogin(app, "harbor", "buyer1@harbor.example.com");
      const cross = await app.inject({ method: "GET", url: `/v1/t/harbor/catalog/documents/${doc.id}`, headers: { cookie: harbor.cookie } });
      assert.equal(cross.statusCode, 404);
      const staticPath = await app.inject({ method: "GET", url: `/assets/${saved!.storage_key}` });
      assert.equal(staticPath.statusCode, 404);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
