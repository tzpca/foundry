import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { parse as parseYaml } from "yaml";
import { AppError } from "../errors.js";
import type { ApiRuntime } from "../http/api-runtime.js";
import { cookieOptions, sessionCookieName } from "../http/cookies.js";
import { asString, collectAttrFilters, parseLimitOffset } from "../http/parse.js";
import { parseQtyInput, parseQtyToMilli } from "../qty.js";
import { getCompany, listCompanyPaymentTerms, listLocations } from "../modules/accounts/service.js";
import { login, logout, publicUser } from "../modules/auth/service.js";
import { loadDocument } from "../modules/catalog/documents.js";
import { lookupPartNumber } from "../modules/catalog/lookup.js";
import { searchCatalogFacets, searchSkus } from "../modules/catalog/search.js";
import { skuDetail } from "../modules/catalog/service.js";
import { addCartLine, clearCart, deleteCartLine, setCartLocation, updateCartLine, viewCart } from "../modules/ordering/cart.js";
import { assertOrderVisible, changeOrderStatus, listOrders, quoteRfq, respondToQuote, submitCheckout } from "../modules/ordering/orders.js";
import { addValidQuickRows, assertQuickLimits, parseQuickCsv, parseQuickText, previewQuickOrder, type QuickRow } from "../modules/ordering/quick-order.js";
import { resolvePrice } from "../modules/pricing/service.js";

function openapiPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "../../openapi/openapi.yaml"), join(process.cwd(), "openapi/openapi.yaml")];
  for (const path of candidates) {
    try { readFileSync(path); return path; } catch { /* continue */ }
  }
  return candidates[1]!;
}

export function registerFrontApi(app: FastifyInstance, rt: ApiRuntime) {
  app.get("/v1/openapi.json", async () => {
    const yaml = readFileSync(openapiPath(), "utf8");
    return parseYaml(yaml);
  });

  app.post("/v1/t/:slug/auth/login", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const ctx = rt.resolveTenant(slug);
    if (!ctx) return rt.notFoundTenant(request, reply);
    const body = (request.body ?? {}) as { email?: string; password?: string };
    const result = await login(ctx.db, rt.clock, rt.throttle, slug, body.email ?? "", body.password ?? "", request.ip);
    reply.setCookie(sessionCookieName(slug), result.token, cookieOptions(rt.config.secureCookies));
    return { user: result.user, csrfToken: result.csrfToken };
  });

  app.post("/v1/t/:slug/auth/logout", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    rt.requireCsrf(request, auth.csrf);
    logout(auth.ctx.db, auth.token);
    reply.clearCookie(sessionCookieName(slug), { path: "/" });
    return { ok: true };
  });

  app.get("/v1/t/:slug/auth/me", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    const company = auth.user.company_id ? getCompany(auth.ctx.db, auth.user.company_id) : null;
    return { user: publicUser(auth.user), role: auth.user.role, company, csrfToken: auth.csrf };
  });

  app.get("/v1/t/:slug/catalog/skus", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    const query = request.query as Record<string, unknown>;
    const { limit, offset } = parseLimitOffset(query);
    const filters = collectAttrFilters(query);
    const result = searchSkus(
      auth.ctx.db,
      { role: auth.user.role, companyId: auth.user.company_id },
      {
        q: asString(query.q),
        category: asString(query.category),
        equals: filters.equals,
        ranges: filters.ranges,
        limit,
        offset,
      },
      { omitMatchedIds: true },
    );
    const companyId = rt.priceCompany(auth.user, asString(query.companyId));
    const qty = parseQtyToMilli(asString(query.qty) ?? "1") ?? 1000;
    const items = result.items.map((sku) => {
      const uom = asString(query.uom) ?? String(sku.default_sell_uom_code);
      const price = companyId
        ? resolvePrice(auth.ctx.db, auth.ctx.tenant.currency, {
            companyId,
            locationId: asString(query.locationId),
            skuId: String(sku.id),
            uomCode: uom,
            qtyMilli: qty,
            date: rt.clock.today(),
          })
        : { source: "price_unavailable" as const };
      return { ...sku, price };
    });
    return { items, total: result.total, limit, offset };
  });

  app.get("/v1/t/:slug/catalog/skus/:skuId", async (request) => {
    const { slug, skuId } = request.params as { slug: string; skuId: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    const query = request.query as Record<string, unknown>;
    const companyId = rt.priceCompany(auth.user, asString(query.companyId));
    const qty = parseQtyToMilli(asString(query.qty) ?? "1") ?? 1000;
    return skuDetail(
      auth.ctx.db,
      auth.ctx.tenant.currency,
      skuId,
      { role: auth.user.role, companyId: auth.user.company_id },
      { companyId, locationId: asString(query.locationId), date: rt.clock.today(), qtyMilli: qty },
    );
  });

  app.get("/v1/t/:slug/catalog/facets", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    const query = request.query as Record<string, unknown>;
    const filters = collectAttrFilters(query);
    return {
      items: searchCatalogFacets(auth.ctx.db, { role: auth.user.role, companyId: auth.user.company_id }, {
        q: asString(query.q),
        category: asString(query.category),
        equals: filters.equals,
        ranges: filters.ranges,
      }),
    };
  });

  app.get("/v1/t/:slug/catalog/lookup", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    const partNumber = asString((request.query as Record<string, unknown>).partNumber) ?? "";
    return lookupPartNumber(auth.ctx.db, partNumber, { role: auth.user.role, companyId: auth.user.company_id });
  });

  app.get("/v1/t/:slug/catalog/documents/:documentId", async (request, reply) => {
    const { slug, documentId } = request.params as { slug: string; documentId: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    const doc = loadDocument(auth.ctx.db, auth.ctx.fileRoot, documentId);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header(
      "Content-Disposition",
      `${doc.cad ? "attachment" : "inline"}; filename="${doc.row.original_filename}"`,
    );
    return reply.type(doc.row.content_type).send(doc.bytes);
  });

  app.post("/v1/t/:slug/pricing/resolve", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as {
      skuId?: string;
      uomCode?: string;
      qty?: string | number;
      companyId?: string;
      locationId?: string;
    };
    const companyId = rt.priceCompany(auth.user, body.companyId);
    if (!companyId) throw new AppError(400, "company_required", "companyId is required.");
    if (auth.user.role === "buyer" && body.companyId && body.companyId !== auth.user.company_id) {
      throw new AppError(404, "not_found", "Not found.");
    }
    const qtyMilli = parseQtyInput(body.qty ?? "1");
    if (!qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    return resolvePrice(auth.ctx.db, auth.ctx.tenant.currency, {
      companyId,
      locationId: body.locationId,
      skuId: body.skuId ?? "",
      uomCode: body.uomCode ?? "EA",
      qtyMilli,
      date: rt.clock.today(),
    });
  });

  app.get("/v1/t/:slug/account/locations", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    return { items: listLocations(auth.ctx.db, auth.user.company_id!, true) };
  });

  app.get("/v1/t/:slug/account/payment-terms", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    return { items: listCompanyPaymentTerms(auth.ctx.db, auth.user.company_id!) };
  });

  app.get("/v1/t/:slug/cart", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    return viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
  });

  app.put("/v1/t/:slug/cart/location", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { locationId?: unknown };
    setCartLocation(auth.ctx.db, rt.clock, auth.user, body.locationId);
    return viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
  });

  app.post("/v1/t/:slug/cart/lines", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { skuId?: string; uomCode?: string; qty?: string | number };
    const qtyMilli = parseQtyInput(body.qty ?? "");
    if (!qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    addCartLine(auth.ctx.db, rt.clock, auth.user.id, {
      skuId: body.skuId ?? "",
      uomCode: (body.uomCode ?? "EA").toUpperCase(),
      qtyMilli,
    });
    return viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
  });

  app.patch("/v1/t/:slug/cart/lines/:lineId", async (request) => {
    const { slug, lineId } = request.params as { slug: string; lineId: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { uomCode?: string; qty?: string | number };
    const qtyMilli = body.qty !== undefined ? parseQtyInput(body.qty) : undefined;
    if (body.qty !== undefined && !qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    updateCartLine(auth.ctx.db, rt.clock, auth.user.id, lineId, {
      uomCode: body.uomCode?.toUpperCase(),
      qtyMilli: qtyMilli ?? undefined,
    });
    return viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
  });

  app.delete("/v1/t/:slug/cart/lines/:lineId", async (request) => {
    const { slug, lineId } = request.params as { slug: string; lineId: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    rt.requireCsrf(request, auth.csrf);
    deleteCartLine(auth.ctx.db, rt.clock, auth.user.id, lineId);
    return viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
  });

  app.delete("/v1/t/:slug/cart", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    rt.requireCsrf(request, auth.csrf);
    clearCart(auth.ctx.db, rt.clock, auth.user.id);
    return viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
  });

  function parseQuickBody(request: FastifyRequest): { rows: QuickRow[]; bytes: number } {
    const ctype = String(request.headers["content-type"] ?? "");
    if (ctype.includes("text/csv")) {
      const text = String(request.body ?? "");
      return { rows: parseQuickCsv(text), bytes: Buffer.byteLength(text) };
    }
    const body = (request.body ?? {}) as { rows?: QuickRow[]; text?: string };
    if (body.text) return { rows: parseQuickText(body.text), bytes: Buffer.byteLength(body.text) };
    const rows = body.rows ?? [];
    return { rows, bytes: Buffer.byteLength(JSON.stringify(rows)) };
  }

  app.post("/v1/t/:slug/cart/quick-order/preview", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const parsed = parseQuickBody(request);
    assertQuickLimits(parsed.rows, parsed.bytes);
    const cart = viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
    return {
      rows: previewQuickOrder(
        auth.ctx.db,
        auth.ctx.tenant.currency,
        { role: auth.user.role, companyId: auth.user.company_id },
        parsed.rows,
        rt.clock.today(),
        cart.locationId,
      ),
    };
  });

  app.post("/v1/t/:slug/cart/quick-order/add", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const parsed = parseQuickBody(request);
    assertQuickLimits(parsed.rows, parsed.bytes);
    const cart = viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
    const preview = previewQuickOrder(
      auth.ctx.db,
      auth.ctx.tenant.currency,
      { role: auth.user.role, companyId: auth.user.company_id },
      parsed.rows,
      rt.clock.today(),
      cart.locationId,
    );
    const added = addValidQuickRows(auth.ctx.db, rt.clock, auth.user.id, preview);
    return { added, rows: preview, cart: viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today()) };
  });

  app.post("/v1/t/:slug/checkout/submit", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as {
      kind?: "order" | "rfq";
      poNumber?: string;
      locationId?: string;
      paymentTermsCode?: string;
      requestedDate?: string;
      notes?: string;
      submissionToken?: string;
    };
    return submitCheckout(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, {
      kind: body.kind === "rfq" ? "rfq" : "order",
      poNumber: body.poNumber,
      locationId: body.locationId ?? "",
      paymentTermsCode: body.paymentTermsCode,
      requestedDate: body.requestedDate,
      notes: body.notes,
      submissionToken: body.submissionToken ?? "",
    });
  });

  app.get("/v1/t/:slug/orders", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    const query = request.query as Record<string, unknown>;
    const { limit, offset } = parseLimitOffset(query);
    return listOrders(auth.ctx.db, { role: auth.user.role, companyId: auth.user.company_id }, {
      kind: asString(query.kind),
      status: asString(query.status),
      companyId: asString(query.companyId),
      limit,
      offset,
    });
  });

  app.get("/v1/t/:slug/orders/:orderId", async (request) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = rt.requireApiAuth(request, slug, rt.allRoles)!;
    return assertOrderVisible(auth.ctx.db, orderId, { role: auth.user.role, companyId: auth.user.company_id });
  });

  app.post("/v1/t/:slug/orders/:orderId/status", async (request) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { status?: string; note?: string };
    return changeOrderStatus(auth.ctx.db, rt.clock, orderId, body.status ?? "", body.note ?? null, auth.user.id);
  });

  app.post("/v1/t/:slug/orders/:orderId/quote", async (request) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = rt.requireApiAuth(request, slug, rt.staffAdmin)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as {
      lines?: { lineId: string; quotedUnitPriceMinor: number }[];
      quoteValidUntil?: string;
      quoteNote?: string;
    };
    return quoteRfq(auth.ctx.db, rt.clock, orderId, {
      lines: body.lines ?? [],
      quoteValidUntil: body.quoteValidUntil,
      quoteNote: body.quoteNote,
    }, auth.user.id);
  });

  app.post("/v1/t/:slug/orders/:orderId/quote-response", async (request) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = rt.requireApiAuth(request, slug, rt.buyerOnly)!;
    rt.requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { decision?: "accept" | "decline" };
    if (body.decision !== "accept" && body.decision !== "decline") {
      throw new AppError(400, "invalid_decision", "Decision must be accept or decline.");
    }
    return respondToQuote(auth.ctx.db, rt.clock, orderId, body.decision, auth.user);
  });
}
