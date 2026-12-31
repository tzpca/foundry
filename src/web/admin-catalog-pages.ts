import type { FastifyInstance } from "fastify";
import { AppError } from "../errors.js";
import { viewerOf } from "../http/viewer.js";
import { requireNonNegativeInteger, requirePositiveInteger, requireSafeInteger } from "../integers.js";
import { listCompanies } from "../modules/accounts/service.js";
import { listAuditEvents } from "../modules/audit/service.js";
import { saveDocument } from "../modules/catalog/documents.js";
import { searchSkus } from "../modules/catalog/search.js";
import {
  addCrossReference,
  createSku,
  getSku,
  listAttributes,
  setSkuAttribute,
  skuAttributes,
  updateSku,
  upsertSkuUom,
  visibleCrossReferences,
} from "../modules/catalog/service.js";
import { listOrders, quoteRfq } from "../modules/ordering/orders.js";
import { createPriceList, listPriceLists, upsertPriceListItem } from "../modules/pricing/service.js";
import { escapeHtml, layout } from "./html.js";
import type { PageRuntime } from "./page-runtime.js";

export function registerAdminCatalogPages(app: FastifyInstance, rt: PageRuntime) {
  app.get("/t/:slug/admin/catalog", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const result = searchSkus(
      auth.ctx.db,
      viewerOf(auth.user),
      { equals: {}, ranges: {}, limit: 50, offset: 0 },
      { omitMatchedIds: true },
    );
    const form = auth.user.role === "distributor_admin"
      ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/catalog" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>SKU <input name="sku" required></label>
          <label>Name <input name="name" required></label>
          <label>Description <input name="description" required></label>
          <label>Manufacturer <input name="manufacturerName" required></label>
          <label>Manufacturer PN <input name="manufacturerPartNumber" required></label>
          <input type="hidden" name="baseUomCode" value="EA">
          <input type="hidden" name="defaultSellUomCode" value="EA">
          <button type="submit">Create SKU</button>
        </form>`
      : "<p>Read-only</p>";
    return rt.send(reply, layout({
      title: "Catalog admin",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Catalog</h1>${form}
        <div class="table-wrap"><table><thead><tr><th>SKU</th><th>Name</th><th>Status</th></tr></thead>
        <tbody>${result.items.map((sku) => `<tr><td><a href="/t/${escapeHtml(slug)}/admin/catalog/${escapeHtml(sku.id)}">${escapeHtml(sku.sku)}</a></td><td>${escapeHtml(sku.name)}</td><td>${escapeHtml(sku.status)}</td></tr>`).join("")}</tbody></table></div>`,
    }));
  });

  app.post("/t/:slug/admin/catalog", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    const sku = createSku(auth.ctx.db, rt.clock, {
      sku: body.sku ?? "",
      name: body.name ?? "",
      description: body.description ?? "",
      manufacturerName: body.manufacturerName ?? "",
      manufacturerPartNumber: body.manufacturerPartNumber ?? "",
      baseUomCode: "EA",
      defaultSellUomCode: "EA",
    }, auth.user.id);
    upsertSkuUom(auth.ctx.db, rt.clock, String(sku!.id), {
      uomCode: "EA",
      factorToBaseMilli: 1000,
      sellable: true,
      minQtyMilli: 1000,
      qtyIncrementMilli: 1000,
    }, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/catalog`);
  });

  app.get("/t/:slug/admin/catalog/:id", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const sku = getSku(auth.ctx.db, id);
    if (!sku) return rt.notFoundTenant(request, reply);
    const attributes = listAttributes(auth.ctx.db);
    const values = skuAttributes(auth.ctx.db, id);
    const refs = visibleCrossReferences(auth.ctx.db, id, { role: auth.user.role, companyId: null });
    const companies = listCompanies(auth.ctx.db, 100, 0).items;
    const form = auth.user.role === "distributor_admin"
      ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/catalog/${escapeHtml(id)}" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Name <input name="name" value="${escapeHtml(sku.name)}"></label>
          <label>Description <input name="description" value="${escapeHtml(sku.description)}"></label>
          <button type="submit">Save SKU</button>
        </form>
        <form method="post" action="/t/${escapeHtml(slug)}/admin/catalog/${escapeHtml(id)}/uoms" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>UOM <input name="uomCode" value="BX"></label>
          <label>Factor to base (thousandths) <input name="factorToBaseMilli" value="100000"></label>
          <button type="submit">Save UOM</button>
        </form>
        <form method="post" action="/t/${escapeHtml(slug)}/admin/catalog/${escapeHtml(id)}/documents" enctype="multipart/form-data" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Title <input name="title"></label>
          <label>Kind <select name="kind"><option>spec_sheet</option><option>sds</option><option>cad</option><option>other</option></select></label>
          <label>File <input type="file" name="file"></label>
          <button type="submit">Upload document</button>
        </form>
        <form method="post" action="/t/${escapeHtml(slug)}/admin/catalog/${escapeHtml(id)}/attributes" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Attribute <select name="attributeId">${attributes.map((attr) => `<option value="${escapeHtml(attr.id)}">${escapeHtml(attr.label)}</option>`).join("")}</select></label>
          <label>Text value <input name="valueText"></label>
          <label>Number value (thousandths) <input name="valueNumberMilli"></label>
          <button type="submit">Save attribute</button>
        </form>
        <form method="post" action="/t/${escapeHtml(slug)}/admin/catalog/${escapeHtml(id)}/cross-references" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Kind <select name="kind"><option>manufacturer</option><option>distributor</option><option>customer</option></select></label>
          <label>Company <select name="companyId"><option value="">None</option>${companies.map((company) => `<option value="${escapeHtml(company.id)}">${escapeHtml(company.name)}</option>`).join("")}</select></label>
          <label>Part number <input name="partNumber" required></label>
          <button type="submit">Add cross-reference</button>
        </form>`
      : "<p>Read-only</p>";
    return rt.send(reply, layout({
      title: String(sku.sku),
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>${escapeHtml(sku.sku)}</h1>
        <h2>Attributes</h2>
        <ul>${values.map((attr) => `<li>${escapeHtml(attr.label)}: ${escapeHtml(attr.value_text ?? attr.value_number_milli ?? "")}</li>`).join("")}</ul>
        <h2>Cross-references</h2>
        <ul>${refs.map((ref) => `<li>${escapeHtml(ref.kind)}: ${escapeHtml(ref.part_number)}</li>`).join("")}</ul>
        ${form}`,
    }));
  });

  app.post("/t/:slug/admin/catalog/:id", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    updateSku(auth.ctx.db, rt.clock, id, request.body as Record<string, unknown>, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/catalog/${id}`);
  });

  app.post("/t/:slug/admin/catalog/:id/uoms", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    upsertSkuUom(auth.ctx.db, rt.clock, id, {
      uomCode: (body.uomCode ?? "EA").toUpperCase(),
      factorToBaseMilli: requirePositiveInteger(body.factorToBaseMilli ?? "1000", "invalid_uom", "UOM factor must be a positive integer in thousandths."),
      sellable: true,
      minQtyMilli: 1000,
      qtyIncrementMilli: 1000,
    }, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/catalog/${id}`);
  });

  app.post("/t/:slug/admin/catalog/:id/attributes", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { attributeId?: string; valueText?: string; valueNumberMilli?: string };
    const valueNumberMilli = body.valueNumberMilli ? requireSafeInteger(body.valueNumberMilli, "invalid_integer", "Numeric attribute values must be integers in thousandths.") : null;
    setSkuAttribute(auth.ctx.db, rt.clock, id, body.attributeId ?? "", body.valueText || null, valueNumberMilli, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/catalog/${id}`);
  });

  app.post("/t/:slug/admin/catalog/:id/cross-references", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { kind?: "manufacturer" | "distributor" | "customer"; companyId?: string; partNumber?: string };
    addCrossReference(auth.ctx.db, rt.clock, {
      skuId: id,
      kind: body.kind ?? "manufacturer",
      companyId: body.kind === "customer" ? body.companyId || null : null,
      partNumber: body.partNumber ?? "",
    }, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/catalog/${id}`);
  });

  app.post("/t/:slug/admin/catalog/:id/documents", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    const file = await request.file();
    if (!file) throw new AppError(400, "file_required", "File is required.");
    const csrfField = file.fields._csrf as { value?: string } | undefined;
    if (csrfField?.value !== auth.csrf) throw new AppError(403, "csrf", "CSRF token mismatch.");
    const bytes = await file.toBuffer();
    const kind = ((file.fields.kind as { value?: string } | undefined)?.value ?? "other") as "spec_sheet" | "sds" | "cad" | "other";
    const title = (file.fields.title as { value?: string } | undefined)?.value ?? file.filename;
    saveDocument(auth.ctx.db, rt.clock, auth.ctx.fileRoot, {
      skuId: id,
      kind,
      title,
      filename: file.filename,
      bytes,
      actorUserId: auth.user.id,
    });
    return reply.redirect(`/t/${slug}/admin/catalog/${id}`);
  });

  app.get("/t/:slug/admin/pricing", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const lists = listPriceLists(auth.ctx.db, 100, 0);
    const form = auth.user.role === "distributor_admin"
      ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/pricing" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Name <input name="name" required></label>
          <label>Kind <select name="kind"><option>list</option><option>break</option><option>contract</option></select></label>
          <label>Company ID <input name="companyId"></label>
          <label>Effective from <input type="date" name="effectiveFrom" required></label>
          <button type="submit">Create price list</button>
        </form>
        <form method="post" action="/t/${escapeHtml(slug)}/admin/pricing/items" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Price list ID <input name="priceListId" required></label>
          <label>SKU ID <input name="skuId" required></label>
          <label>UOM <input name="uomCode" value="EA"></label>
          <label>Min qty (thousandths) <input name="minQtyMilli" value="1000"></label>
          <label>Unit price (minor units) <input name="unitPriceMinor" required></label>
          <button type="submit">Add item</button>
        </form>`
      : "<p>Read-only</p>";
    return rt.send(reply, layout({
      title: "Pricing",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Pricing</h1>${form}
        <div class="table-wrap"><table><thead><tr><th>ID</th><th>Name</th><th>Kind</th></tr></thead>
        <tbody>${lists.items.map((list) => `<tr><td>${escapeHtml(list.id)}</td><td>${escapeHtml(list.name)}</td><td>${escapeHtml(list.kind)}</td></tr>`).join("")}</tbody></table></div>`,
    }));
  });

  app.post("/t/:slug/admin/pricing", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    try {
      createPriceList(auth.ctx.db, rt.clock, {
        name: body.name ?? "",
        kind: (body.kind as "list" | "break" | "contract") ?? "list",
        companyId: body.companyId || null,
        effectiveFrom: body.effectiveFrom ?? rt.clock.today(),
      }, auth.user.id);
      return reply.redirect(`/t/${slug}/admin/pricing`);
    } catch (error) {
      const message = error instanceof AppError ? error.message : "Could not save price list.";
      return reply.status(error instanceof AppError ? error.status : 400).type("text/html").send(layout({
        title: "Pricing",
        slug,
        tenantName: auth.ctx.tenant.name,
        user: { displayName: auth.user.display_name, role: auth.user.role },
        csrf: auth.csrf,
        error: message,
        body: `<p><a href="/t/${escapeHtml(slug)}/admin/pricing">Back to pricing</a></p>`,
      }));
    }
  });

  app.post("/t/:slug/admin/pricing/items", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    try {
      upsertPriceListItem(auth.ctx.db, rt.clock, body.priceListId ?? "", {
        skuId: body.skuId ?? "",
        uomCode: body.uomCode ?? "EA",
        minQtyMilli: requirePositiveInteger(body.minQtyMilli ?? "1000", "invalid_tier", "Minimum quantity must be an integer in thousandths."),
        unitPriceMinor: requireNonNegativeInteger(body.unitPriceMinor ?? "0", "invalid_price", "Price must be a non-negative integer in minor units."),
      }, auth.user.id);
      return reply.redirect(`/t/${slug}/admin/pricing`);
    } catch (error) {
      const message = error instanceof AppError ? error.message : "Could not save price item.";
      return reply.status(error instanceof AppError ? error.status : 400).type("text/html").send(layout({
        title: "Pricing",
        slug,
        tenantName: auth.ctx.tenant.name,
        user: { displayName: auth.user.display_name, role: auth.user.role },
        csrf: auth.csrf,
        error: message,
        body: `<p><a href="/t/${escapeHtml(slug)}/admin/pricing">Back to pricing</a></p>`,
      }));
    }
  });

  app.get("/t/:slug/admin/orders", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const list = listOrders(auth.ctx.db, viewerOf(auth.user), { kind: "order", limit: 50, offset: 0 });
    return rt.send(reply, layout({
      title: "Orders",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Orders</h1><ul>${list.items.map((order) => `<li><a href="/t/${escapeHtml(slug)}/orders/${escapeHtml(order.id)}">${escapeHtml(order.number)}</a> · ${escapeHtml(order.status)}</li>`).join("")}</ul>`,
    }));
  });

  app.get("/t/:slug/admin/rfqs", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const list = listOrders(auth.ctx.db, viewerOf(auth.user), { kind: "rfq", limit: 50, offset: 0 });
    return rt.send(reply, layout({
      title: "RFQs",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>RFQs</h1>
        <ul>${list.items.map((order) => `<li><a href="/t/${escapeHtml(slug)}/orders/${escapeHtml(order.id)}">${escapeHtml(order.number)}</a> · ${escapeHtml(order.status)}</li>`).join("")}</ul>
        <form method="post" action="/t/${escapeHtml(slug)}/admin/rfqs/quote" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>RFQ ID <input name="orderId" required></label>
          <label>Line ID <input name="lineId" required></label>
          <label>Quoted unit price (minor) <input name="quotedUnitPriceMinor" required></label>
          <button type="submit">Quote RFQ</button>
        </form>`,
    }));
  });

  app.post("/t/:slug/admin/rfqs/quote", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    quoteRfq(auth.ctx.db, rt.clock, body.orderId ?? "", {
      lines: [{ lineId: body.lineId ?? "", quotedUnitPriceMinor: requireNonNegativeInteger(body.quotedUnitPriceMinor ?? "", "invalid_price", "Quoted price must be a non-negative integer in minor units.") }],
    }, auth.user.id);
    return reply.redirect(`/t/${slug}/orders/${body.orderId}`);
  });

  app.get("/t/:slug/admin/audit", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    const events = listAuditEvents(auth.ctx.db, 100, 0);
    return rt.send(reply, layout({
      title: "Audit log",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Audit log</h1>
        <div class="table-wrap"><table><thead><tr><th>When</th><th>Action</th><th>Summary</th></tr></thead>
        <tbody>${events.items.map((event) => `<tr><td>${escapeHtml(event.created_at)}</td><td>${escapeHtml(event.action)}</td><td>${escapeHtml(event.summary)}</td></tr>`).join("")}</tbody></table></div>`,
    }));
  });
}
