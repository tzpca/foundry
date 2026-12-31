import type { FastifyInstance } from "fastify";
import { AppError } from "../errors.js";
import type { ApiRuntime } from "../http/api-runtime.js";
import { asString, parseLimitOffset } from "../http/parse.js";
import { requireSafeInteger } from "../integers.js";
import {
  createCompany, createLocation, getCompany, listCompanies, listCompanyPaymentTerms, listLocations, listPaymentTerms, setCompanyPaymentTerms, updateCompany, updateLocation,
} from "../modules/accounts/service.js";
import { listAuditEvents } from "../modules/audit/service.js";
import { createUser, listUsers, setUserPassword, setUserStatus } from "../modules/auth/service.js";
import { saveDocument } from "../modules/catalog/documents.js";
import { searchSkus } from "../modules/catalog/search.js";
import {
  addCrossReference, createAttribute, createCategory, createSku, getSku, listAttributes, listCategories, setSkuAttribute, skuDetail, updateSku, upsertSkuUom, visibleCrossReferences,
} from "../modules/catalog/service.js";
import { listSkuUoms } from "../modules/catalog/uom.js";
import { createPriceList, listPriceListItems, listPriceLists, updatePriceList, upsertPriceListItem } from "../modules/pricing/service.js";
import type { Role } from "../platform/types.js";

export function registerAdminApi(app: FastifyInstance, rt: ApiRuntime) {
  app.get("/v1/t/:slug/admin/companies", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    const { limit, offset } = parseLimitOffset(request.query as Record<string, unknown>);
    return listCompanies(auth.ctx.db, limit, offset);
  });
  app.post("/v1/t/:slug/admin/companies", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { accountNumber?: string; name?: string; defaultPaymentTermsCode?: string };
    return createCompany(auth.ctx.db, rt.clock, {
      accountNumber: body.accountNumber ?? "",
      name: body.name ?? "",
      defaultPaymentTermsCode: body.defaultPaymentTermsCode,
    }, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/companies/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    return updateCompany(auth.ctx.db, rt.clock, id, request.body as Record<string, never>, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/companies/:id/locations", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    if (!getCompany(auth.ctx.db, id)) throw new AppError(404, "not_found", "Company not found.");
    return { items: listLocations(auth.ctx.db, id) };
  });
  app.post("/v1/t/:slug/admin/companies/:id/locations", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = request.body as {
      kind: "branch" | "job_site";
      code: string;
      name: string;
      addressLine1: string;
      city: string;
      region: string;
      postalCode: string;
      country: string;
    };
    return createLocation(auth.ctx.db, rt.clock, id, body, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/companies/:id/locations/:locationId", async (request) => {
    const { slug, id, locationId } = request.params as { slug: string; id: string; locationId: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    return updateLocation(auth.ctx.db, rt.clock, id, locationId, request.body as Record<string, unknown>, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/companies/:id/payment-terms", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    return { items: listCompanyPaymentTerms(auth.ctx.db, id), available: listPaymentTerms(auth.ctx.db) };
  });
  app.post("/v1/t/:slug/admin/companies/:id/payment-terms", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { codes?: string[] };
    return { items: setCompanyPaymentTerms(auth.ctx.db, rt.clock, id, body.codes ?? [], auth.user.id) };
  });

  app.get("/v1/t/:slug/admin/users", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    const { limit, offset } = parseLimitOffset(request.query as Record<string, unknown>);
    return listUsers(auth.ctx.db, limit, offset);
  });
  app.post("/v1/t/:slug/admin/users", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as {
      email?: string;
      displayName?: string;
      password?: string;
      role?: Role;
      companyId?: string;
    };
    return createUser(auth.ctx.db, rt.clock, {
      email: body.email ?? "",
      displayName: body.displayName ?? body.email ?? "",
      password: body.password ?? "",
      role: body.role ?? "buyer",
      companyId: body.companyId ?? null,
      actorUserId: auth.user.id,
    });
  });
  app.patch("/v1/t/:slug/admin/users/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { status?: "active" | "disabled"; password?: string };
    if (body.status) setUserStatus(auth.ctx.db, rt.clock, id, body.status, auth.user.id);
    if (body.password) await setUserPassword(auth.ctx.db, rt.clock, id, body.password, auth.user.id);
    return { ok: true };
  });

  app.get("/v1/t/:slug/admin/skus", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    const query = request.query as Record<string, unknown>;
    const { limit, offset } = parseLimitOffset(query);
    const result = searchSkus(
      auth.ctx.db,
      { role: auth.user.role, companyId: null },
      {
        q: asString(query.q),
        equals: {},
        ranges: {},
        limit,
        offset,
      },
      { omitMatchedIds: true },
    );
    return { items: result.items, total: result.total, limit, offset };
  });
  app.post("/v1/t/:slug/admin/skus", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    return createSku(auth.ctx.db, rt.clock, request.body as never, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/skus/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    return updateSku(auth.ctx.db, rt.clock, id, request.body as Record<string, unknown>, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/skus/:id/uoms", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    if (!getSku(auth.ctx.db, id)) throw new AppError(404, "not_found", "SKU not found.");
    return { items: listSkuUoms(auth.ctx.db, id) };
  });
  app.post("/v1/t/:slug/admin/skus/:id/uoms", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    return { items: upsertSkuUom(auth.ctx.db, rt.clock, id, request.body as never, auth.user.id) };
  });
  app.get("/v1/t/:slug/admin/skus/:id/attributes", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    return skuDetail(auth.ctx.db, auth.ctx.tenant.currency, id, { role: auth.user.role, companyId: null }, {
      companyId: null,
      date: rt.clock.today(),
      qtyMilli: 1000,
    }).attributes;
  });
  app.post("/v1/t/:slug/admin/skus/:id/attributes", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { attributeId?: string; valueText?: string; valueNumberMilli?: number | string };
    const valueNumberMilli = body.valueNumberMilli === undefined || body.valueNumberMilli === null || body.valueNumberMilli === ""
      ? null
      : requireSafeInteger(body.valueNumberMilli, "invalid_integer", "Numeric attribute values must be integers in thousandths.");
    return setSkuAttribute(auth.ctx.db, rt.clock, id, body.attributeId ?? "", body.valueText ?? null, valueNumberMilli, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/skus/:id/cross-references", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    return { items: visibleCrossReferences(auth.ctx.db, id, { role: auth.user.role, companyId: null }) };
  });
  app.post("/v1/t/:slug/admin/skus/:id/cross-references", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = request.body as { kind: "manufacturer" | "distributor" | "customer"; companyId?: string; partNumber: string; label?: string };
    return addCrossReference(auth.ctx.db, rt.clock, { skuId: id, ...body }, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/skus/:id/documents", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    return skuDetail(auth.ctx.db, auth.ctx.tenant.currency, id, { role: auth.user.role, companyId: null }, {
      companyId: null,
      date: rt.clock.today(),
      qtyMilli: 1000,
    }).documents;
  });
  app.post("/v1/t/:slug/admin/skus/:id/documents", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const file = await request.file();
    if (!file) throw new AppError(400, "file_required", "File is required.");
    const bytes = await file.toBuffer();
    const kindField = (file.fields.kind as { value?: string } | undefined)?.value ?? "other";
    const titleField = (file.fields.title as { value?: string } | undefined)?.value ?? file.filename;
    return saveDocument(auth.ctx.db, rt.clock, auth.ctx.fileRoot, {
      skuId: id,
      kind: (["spec_sheet", "sds", "cad", "other"].includes(kindField) ? kindField : "other") as "spec_sheet" | "sds" | "cad" | "other",
      title: titleField,
      filename: file.filename,
      bytes,
      actorUserId: auth.user.id,
    });
  });

  app.get("/v1/t/:slug/admin/attributes", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    return { items: listAttributes(auth.ctx.db) };
  });
  app.post("/v1/t/:slug/admin/attributes", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    return createAttribute(auth.ctx.db, rt.clock, request.body as never, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/attributes/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = request.body as { label?: string; filterable?: boolean; sortOrder?: number };
    auth.ctx.db.run("UPDATE attribute_definitions SET label = COALESCE(?, label), filterable = COALESCE(?, filterable), sort_order = COALESCE(?, sort_order) WHERE id = ?", [
      body.label ?? null,
      body.filterable === undefined ? null : body.filterable ? 1 : 0,
      body.sortOrder ?? null,
      id,
    ]);
    return auth.ctx.db.get("SELECT * FROM attribute_definitions WHERE id = ?", [id]);
  });
  app.get("/v1/t/:slug/admin/categories", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    return { items: listCategories(auth.ctx.db) };
  });
  app.post("/v1/t/:slug/admin/categories", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { name?: string; parentId?: string };
    return createCategory(auth.ctx.db, rt.clock, body.name ?? "", body.parentId ?? null, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/categories/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { name?: string };
    auth.ctx.db.run("UPDATE categories SET name = COALESCE(?, name) WHERE id = ?", [body.name ?? null, id]);
    return auth.ctx.db.get("SELECT * FROM categories WHERE id = ?", [id]);
  });

  app.get("/v1/t/:slug/admin/price-lists", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    const { limit, offset } = parseLimitOffset(request.query as Record<string, unknown>);
    return listPriceLists(auth.ctx.db, limit, offset);
  });
  app.post("/v1/t/:slug/admin/price-lists", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    return createPriceList(auth.ctx.db, rt.clock, request.body as never, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/price-lists/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    return updatePriceList(auth.ctx.db, rt.clock, id, request.body as Record<string, unknown>, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/price-lists/:id/items", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    return { items: listPriceListItems(auth.ctx.db, id) };
  });
  app.post("/v1/t/:slug/admin/price-lists/:id/items", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    rt.requireCsrf(request, auth.csrf);
    return { items: upsertPriceListItem(auth.ctx.db, rt.clock, id, request.body as never, auth.user.id) };
  });
  app.get("/v1/t/:slug/admin/audit-events", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.adminOnly)!;
    const { limit, offset } = parseLimitOffset(request.query as Record<string, unknown>);
    return listAuditEvents(auth.ctx.db, limit, offset);
  });
}
