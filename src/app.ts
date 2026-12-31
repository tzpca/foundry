import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { parse as parseYaml } from "yaml";
import { systemClock, type Clock } from "./clock.js";
import type { AppConfig } from "./config.js";
import { migrateAll, openPlatformDb } from "./db/migrate.js";
import { ConnectionRouter, type TenantContext } from "./db/router.js";
import { AppError, errorBody } from "./errors.js";
import { asString, collectAttrFilters, parseFormBody, parseLimitOffset } from "./http/parse.js";
import { cookieOptions, sessionCookieName } from "./http/cookies.js";
import {
  createCompany,
  createLocation,
  getCompany,
  listCompanies,
  listCompanyPaymentTerms,
  listLocations,
  listPaymentTerms,
  setCompanyPaymentTerms,
  updateCompany,
  updateLocation,
} from "./modules/accounts/service.js";
import { listAuditEvents } from "./modules/audit/service.js";
import {
  createUser,
  listUsers,
  loadSession,
  login,
  logout,
  publicUser,
  setUserPassword,
  setUserStatus,
} from "./modules/auth/service.js";
import { LoginThrottle } from "./modules/auth/throttle.js";
import { loadDocument, saveDocument } from "./modules/catalog/documents.js";
import { lookupPartNumber } from "./modules/catalog/lookup.js";
import { catalogFacets, searchSkus } from "./modules/catalog/search.js";
import {
  addCrossReference,
  createAttribute,
  createCategory,
  createSku,
  getSku,
  listAttributes,
  listCategories,
  setSkuAttribute,
  skuDetail,
  updateSku,
  upsertSkuUom,
  visibleCrossReferences,
} from "./modules/catalog/service.js";
import { listSkuUoms } from "./modules/catalog/uom.js";
import {
  addCartLine,
  clearCart,
  deleteCartLine,
  updateCartLine,
  viewCart,
} from "./modules/ordering/cart.js";
import {
  assertOrderVisible,
  changeOrderStatus,
  listOrders,
  quoteRfq,
  respondToQuote,
  submitCheckout,
} from "./modules/ordering/orders.js";
import {
  addValidQuickRows,
  assertQuickLimits,
  parseQuickCsv,
  parseQuickText,
  previewQuickOrder,
  type QuickRow,
} from "./modules/ordering/quick-order.js";
import {
  createPriceList,
  listPriceListItems,
  listPriceLists,
  resolvePrice,
  updatePriceList,
  upsertPriceListItem,
} from "./modules/pricing/service.js";
import { resolveActiveTenant } from "./platform/registry.js";
import type { Role, UserRecord } from "./platform/types.js";
import { parseQtyToMilli } from "./qty.js";
import { registerPages } from "./web/pages.js";

export type FoundryApp = Awaited<ReturnType<typeof buildApp>>;

type Authed = {
  ctx: TenantContext;
  user: UserRecord;
  csrf: string;
  token: string;
};

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

function openapiPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "../openapi/openapi.yaml"), join(process.cwd(), "openapi/openapi.yaml")];
  for (const path of candidates) {
    try {
      readFileSync(path);
      return path;
    } catch {
      /* continue */
    }
  }
  return candidates[1]!;
}

function staticRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "web/static");
}

export async function buildApp(config: AppConfig) {
  const clock: Clock = config.clock
    ? { now: config.clock, today: () => config.clock!().toISOString().slice(0, 10) }
    : systemClock();
  migrateAll(config.dataDir);
  const platform = openPlatformDb(config.dataDir, clock);
  const router = new ConnectionRouter(config.dataDir, clock);
  const throttle = new LoginThrottle();
  const registeredApi: { method: string; url: string }[] = [];

  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024 } });
  await app.register(fastifyStatic, { root: staticRoot(), prefix: "/assets/" });

  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
    done(null, parseFormBody(String(body)));
  });
  app.addContentTypeParser("text/csv", { parseAs: "string" }, (_req, body, done) => {
    done(null, String(body));
  });

  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === "HEAD") continue;
      registeredApi.push({ method, url: route.url });
    }
  });

  app.addHook("onSend", async (_req, reply, payload) => {
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) reply.header(key, value);
    return payload;
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      if (request.url.startsWith("/v1/")) {
        return reply.status(error.status).send(errorBody(error));
      }
      return reply.status(error.status).type("text/plain").send(error.message);
    }
    request.log.error(error);
    if (request.url.startsWith("/v1/")) {
      return reply.status(500).send({ error: { code: "internal_error", message: "Unexpected error." } });
    }
    return reply.status(500).type("text/plain").send("Unexpected error.");
  });

  const notFoundTenant = (request: FastifyRequest, reply: FastifyReply) => {
    if (request.url.startsWith("/v1/")) {
      return reply.status(404).send({ error: { code: "not_found", message: "Not found." } });
    }
    return reply.status(404).type("text/plain").send("Not found.");
  };

  function resolveTenant(slug: string): TenantContext | null {
    const tenant = resolveActiveTenant(platform, slug);
    if (!tenant) return null;
    return router.openTenant(tenant);
  }

  function readToken(request: FastifyRequest, slug: string): string | undefined {
    const raw = request.cookies[sessionCookieName(slug)];
    return raw || undefined;
  }

  function requireApiAuth(request: FastifyRequest, slug: string, roles: Role[] | "public"): Authed | null {
    const ctx = resolveTenant(slug);
    if (!ctx) throw new AppError(404, "not_found", "Not found.");
    if (roles === "public") {
      return { ctx, user: null as unknown as UserRecord, csrf: "", token: "" };
    }
    const token = readToken(request, slug);
    const loaded = loadSession(ctx.db, clock, token);
    if (!loaded) throw new AppError(401, "unauthenticated", "Sign in required.");
    if (!roles.includes(loaded.user.role)) throw new AppError(403, "forbidden", "Not allowed.");
    return { ctx, user: loaded.user, csrf: loaded.session.csrf_token, token: token! };
  }

  function requireCsrf(request: FastifyRequest, csrf: string) {
    const header = request.headers["x-csrf-token"];
    const body = request.body as Record<string, unknown> | undefined;
    const provided = (typeof header === "string" ? header : undefined) ?? (body && typeof body._csrf === "string" ? body._csrf : undefined);
    if (!provided || provided !== csrf) throw new AppError(403, "csrf", "CSRF token mismatch.");
  }

  const allRoles: Role[] = ["distributor_admin", "distributor_staff", "buyer"];
  const staffAdmin: Role[] = ["distributor_admin", "distributor_staff"];
  const adminOnly: Role[] = ["distributor_admin"];
  const buyerOnly: Role[] = ["buyer"];

  function priceCompany(user: UserRecord, queryCompanyId?: string): string | null {
    if (user.role === "buyer") return user.company_id;
    return queryCompanyId ?? null;
  }

  app.get("/v1/openapi.json", async () => {
    const yaml = readFileSync(openapiPath(), "utf8");
    return parseYaml(yaml);
  });

  app.post("/v1/t/:slug/auth/login", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const ctx = resolveTenant(slug);
    if (!ctx) return notFoundTenant(request, reply);
    const body = (request.body ?? {}) as { email?: string; password?: string };
    const result = await login(ctx.db, clock, throttle, slug, body.email ?? "", body.password ?? "");
    reply.setCookie(sessionCookieName(slug), result.token, cookieOptions(config.secureCookies));
    return { user: result.user, csrfToken: result.csrfToken };
  });

  app.post("/v1/t/:slug/auth/logout", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, allRoles)!;
    requireCsrf(request, auth.csrf);
    logout(auth.ctx.db, auth.token);
    reply.clearCookie(sessionCookieName(slug), { path: "/" });
    return { ok: true };
  });

  app.get("/v1/t/:slug/auth/me", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, allRoles)!;
    const company = auth.user.company_id ? getCompany(auth.ctx.db, auth.user.company_id) : null;
    return { user: publicUser(auth.user), role: auth.user.role, company, csrfToken: auth.csrf };
  });

  app.get("/v1/t/:slug/catalog/skus", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, allRoles)!;
    const query = request.query as Record<string, unknown>;
    const { limit, offset } = parseLimitOffset(query);
    const filters = collectAttrFilters(query);
    const result = searchSkus(auth.ctx.db, { role: auth.user.role, companyId: auth.user.company_id }, {
      q: asString(query.q),
      category: asString(query.category),
      equals: filters.equals,
      ranges: filters.ranges,
      limit,
      offset,
    });
    const companyId = priceCompany(auth.user, asString(query.companyId));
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
            date: clock.today(),
          })
        : { source: "price_unavailable" as const };
      return { ...sku, price };
    });
    return { items, total: result.total, limit, offset };
  });

  app.get("/v1/t/:slug/catalog/skus/:skuId", async (request) => {
    const { slug, skuId } = request.params as { slug: string; skuId: string };
    const auth = requireApiAuth(request, slug, allRoles)!;
    const query = request.query as Record<string, unknown>;
    const companyId = priceCompany(auth.user, asString(query.companyId));
    const qty = parseQtyToMilli(asString(query.qty) ?? "1") ?? 1000;
    return skuDetail(
      auth.ctx.db,
      auth.ctx.tenant.currency,
      skuId,
      { role: auth.user.role, companyId: auth.user.company_id },
      { companyId, locationId: asString(query.locationId), date: clock.today(), qtyMilli: qty },
    );
  });

  app.get("/v1/t/:slug/catalog/facets", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, allRoles)!;
    const query = request.query as Record<string, unknown>;
    const filters = collectAttrFilters(query);
    const result = searchSkus(auth.ctx.db, { role: auth.user.role, companyId: auth.user.company_id }, {
      q: asString(query.q),
      category: asString(query.category),
      equals: filters.equals,
      ranges: filters.ranges,
      limit: 10000,
      offset: 0,
    });
    return { items: catalogFacets(auth.ctx.db, result.matchedIds) };
  });

  app.get("/v1/t/:slug/catalog/lookup", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, allRoles)!;
    const partNumber = asString((request.query as Record<string, unknown>).partNumber) ?? "";
    return lookupPartNumber(auth.ctx.db, partNumber, { role: auth.user.role, companyId: auth.user.company_id });
  });

  app.get("/v1/t/:slug/catalog/documents/:documentId", async (request, reply) => {
    const { slug, documentId } = request.params as { slug: string; documentId: string };
    const auth = requireApiAuth(request, slug, allRoles)!;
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
    const auth = requireApiAuth(request, slug, allRoles)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as {
      skuId?: string;
      uomCode?: string;
      qty?: string | number;
      companyId?: string;
      locationId?: string;
    };
    const companyId = priceCompany(auth.user, body.companyId);
    if (!companyId) throw new AppError(400, "company_required", "companyId is required.");
    if (auth.user.role === "buyer" && body.companyId && body.companyId !== auth.user.company_id) {
      throw new AppError(404, "not_found", "Not found.");
    }
    const qtyMilli = typeof body.qty === "number" ? Math.round(body.qty * 1000) : parseQtyToMilli(String(body.qty ?? "1"));
    if (!qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    return resolvePrice(auth.ctx.db, auth.ctx.tenant.currency, {
      companyId,
      locationId: body.locationId,
      skuId: body.skuId ?? "",
      uomCode: body.uomCode ?? "EA",
      qtyMilli,
      date: clock.today(),
    });
  });

  app.get("/v1/t/:slug/account/locations", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    return { items: listLocations(auth.ctx.db, auth.user.company_id!, true) };
  });

  app.get("/v1/t/:slug/account/payment-terms", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    return { items: listCompanyPaymentTerms(auth.ctx.db, auth.user.company_id!) };
  });

  app.get("/v1/t/:slug/cart", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    return viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
  });

  app.post("/v1/t/:slug/cart/lines", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { skuId?: string; uomCode?: string; qty?: string };
    const qtyMilli = parseQtyToMilli(String(body.qty ?? ""));
    if (!qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    addCartLine(auth.ctx.db, clock, auth.user.id, {
      skuId: body.skuId ?? "",
      uomCode: (body.uomCode ?? "EA").toUpperCase(),
      qtyMilli,
    });
    return viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
  });

  app.patch("/v1/t/:slug/cart/lines/:lineId", async (request) => {
    const { slug, lineId } = request.params as { slug: string; lineId: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { uomCode?: string; qty?: string };
    const qtyMilli = body.qty !== undefined ? parseQtyToMilli(String(body.qty)) : undefined;
    if (body.qty !== undefined && !qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    updateCartLine(auth.ctx.db, clock, auth.user.id, lineId, {
      uomCode: body.uomCode?.toUpperCase(),
      qtyMilli: qtyMilli ?? undefined,
    });
    return viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
  });

  app.delete("/v1/t/:slug/cart/lines/:lineId", async (request) => {
    const { slug, lineId } = request.params as { slug: string; lineId: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    requireCsrf(request, auth.csrf);
    deleteCartLine(auth.ctx.db, clock, auth.user.id, lineId);
    return viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
  });

  app.delete("/v1/t/:slug/cart", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    requireCsrf(request, auth.csrf);
    clearCart(auth.ctx.db, clock, auth.user.id);
    return viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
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
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    requireCsrf(request, auth.csrf);
    const parsed = parseQuickBody(request);
    assertQuickLimits(parsed.rows, parsed.bytes);
    const cart = viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
    return {
      rows: previewQuickOrder(
        auth.ctx.db,
        auth.ctx.tenant.currency,
        { role: auth.user.role, companyId: auth.user.company_id },
        parsed.rows,
        clock.today(),
        cart.locationId,
      ),
    };
  });

  app.post("/v1/t/:slug/cart/quick-order/add", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    requireCsrf(request, auth.csrf);
    const parsed = parseQuickBody(request);
    assertQuickLimits(parsed.rows, parsed.bytes);
    const cart = viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
    const preview = previewQuickOrder(
      auth.ctx.db,
      auth.ctx.tenant.currency,
      { role: auth.user.role, companyId: auth.user.company_id },
      parsed.rows,
      clock.today(),
      cart.locationId,
    );
    const added = addValidQuickRows(auth.ctx.db, clock, auth.user.id, preview);
    return { added, rows: preview, cart: viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today()) };
  });

  app.post("/v1/t/:slug/checkout/submit", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as {
      kind?: "order" | "rfq";
      poNumber?: string;
      locationId?: string;
      paymentTermsCode?: string;
      requestedDate?: string;
      notes?: string;
      submissionToken?: string;
    };
    return submitCheckout(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, {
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
    const auth = requireApiAuth(request, slug, allRoles)!;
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
    const auth = requireApiAuth(request, slug, allRoles)!;
    return assertOrderVisible(auth.ctx.db, orderId, { role: auth.user.role, companyId: auth.user.company_id });
  });

  app.post("/v1/t/:slug/orders/:orderId/status", async (request) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { status?: string; note?: string };
    return changeOrderStatus(auth.ctx.db, clock, orderId, body.status ?? "", body.note ?? null, auth.user.id);
  });

  app.post("/v1/t/:slug/orders/:orderId/quote", async (request) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as {
      lines?: { lineId: string; quotedUnitPriceMinor: number }[];
      quoteValidUntil?: string;
      quoteNote?: string;
    };
    return quoteRfq(auth.ctx.db, clock, orderId, {
      lines: body.lines ?? [],
      quoteValidUntil: body.quoteValidUntil,
      quoteNote: body.quoteNote,
    }, auth.user.id);
  });

  app.post("/v1/t/:slug/orders/:orderId/quote-response", async (request) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = requireApiAuth(request, slug, buyerOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { decision?: "accept" | "decline" };
    if (body.decision !== "accept" && body.decision !== "decline") {
      throw new AppError(400, "invalid_decision", "Decision must be accept or decline.");
    }
    return respondToQuote(auth.ctx.db, clock, orderId, body.decision, auth.user);
  });

  app.get("/v1/t/:slug/admin/companies", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    const { limit, offset } = parseLimitOffset(request.query as Record<string, unknown>);
    return listCompanies(auth.ctx.db, limit, offset);
  });
  app.post("/v1/t/:slug/admin/companies", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { accountNumber?: string; name?: string; defaultPaymentTermsCode?: string };
    return createCompany(auth.ctx.db, clock, {
      accountNumber: body.accountNumber ?? "",
      name: body.name ?? "",
      defaultPaymentTermsCode: body.defaultPaymentTermsCode,
    }, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/companies/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    return updateCompany(auth.ctx.db, clock, id, request.body as Record<string, never>, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/companies/:id/locations", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    if (!getCompany(auth.ctx.db, id)) throw new AppError(404, "not_found", "Company not found.");
    return { items: listLocations(auth.ctx.db, id) };
  });
  app.post("/v1/t/:slug/admin/companies/:id/locations", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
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
    return createLocation(auth.ctx.db, clock, id, body, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/companies/:id/locations/:locationId", async (request) => {
    const { slug, id, locationId } = request.params as { slug: string; id: string; locationId: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    return updateLocation(auth.ctx.db, clock, id, locationId, request.body as Record<string, unknown>, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/companies/:id/payment-terms", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    return { items: listCompanyPaymentTerms(auth.ctx.db, id), available: listPaymentTerms(auth.ctx.db) };
  });
  app.post("/v1/t/:slug/admin/companies/:id/payment-terms", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { codes?: string[] };
    return { items: setCompanyPaymentTerms(auth.ctx.db, clock, id, body.codes ?? [], auth.user.id) };
  });

  app.get("/v1/t/:slug/admin/users", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    const { limit, offset } = parseLimitOffset(request.query as Record<string, unknown>);
    return listUsers(auth.ctx.db, limit, offset);
  });
  app.post("/v1/t/:slug/admin/users", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as {
      email?: string;
      displayName?: string;
      password?: string;
      role?: Role;
      companyId?: string;
    };
    return createUser(auth.ctx.db, clock, {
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
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { status?: "active" | "disabled"; password?: string };
    if (body.status) setUserStatus(auth.ctx.db, clock, id, body.status, auth.user.id);
    if (body.password) await setUserPassword(auth.ctx.db, clock, id, body.password, auth.user.id);
    return { ok: true };
  });

  app.get("/v1/t/:slug/admin/skus", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    const query = request.query as Record<string, unknown>;
    const { limit, offset } = parseLimitOffset(query);
    const result = searchSkus(auth.ctx.db, { role: auth.user.role, companyId: null }, {
      q: asString(query.q),
      equals: {},
      ranges: {},
      limit,
      offset,
    });
    return { items: result.items, total: result.total, limit, offset };
  });
  app.post("/v1/t/:slug/admin/skus", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    return createSku(auth.ctx.db, clock, request.body as never, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/skus/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    return updateSku(auth.ctx.db, clock, id, request.body as Record<string, unknown>, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/skus/:id/uoms", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    if (!getSku(auth.ctx.db, id)) throw new AppError(404, "not_found", "SKU not found.");
    return { items: listSkuUoms(auth.ctx.db, id) };
  });
  app.post("/v1/t/:slug/admin/skus/:id/uoms", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    return { items: upsertSkuUom(auth.ctx.db, clock, id, request.body as never, auth.user.id) };
  });
  app.get("/v1/t/:slug/admin/skus/:id/attributes", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    return skuDetail(auth.ctx.db, auth.ctx.tenant.currency, id, { role: auth.user.role, companyId: null }, {
      companyId: null,
      date: clock.today(),
      qtyMilli: 1000,
    }).attributes;
  });
  app.post("/v1/t/:slug/admin/skus/:id/attributes", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { attributeId?: string; valueText?: string; valueNumberMilli?: number };
    return setSkuAttribute(auth.ctx.db, clock, id, body.attributeId ?? "", body.valueText ?? null, body.valueNumberMilli ?? null, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/skus/:id/cross-references", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    return { items: visibleCrossReferences(auth.ctx.db, id, { role: auth.user.role, companyId: null }) };
  });
  app.post("/v1/t/:slug/admin/skus/:id/cross-references", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    const body = request.body as { kind: "manufacturer" | "distributor" | "customer"; companyId?: string; partNumber: string; label?: string };
    return addCrossReference(auth.ctx.db, clock, { skuId: id, ...body }, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/skus/:id/documents", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    return skuDetail(auth.ctx.db, auth.ctx.tenant.currency, id, { role: auth.user.role, companyId: null }, {
      companyId: null,
      date: clock.today(),
      qtyMilli: 1000,
    }).documents;
  });
  app.post("/v1/t/:slug/admin/skus/:id/documents", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    const file = await request.file();
    if (!file) throw new AppError(400, "file_required", "File is required.");
    const bytes = await file.toBuffer();
    const kindField = (file.fields.kind as { value?: string } | undefined)?.value ?? "other";
    const titleField = (file.fields.title as { value?: string } | undefined)?.value ?? file.filename;
    return saveDocument(auth.ctx.db, clock, auth.ctx.fileRoot, {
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
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    return { items: listAttributes(auth.ctx.db) };
  });
  app.post("/v1/t/:slug/admin/attributes", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    return createAttribute(auth.ctx.db, clock, request.body as never, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/attributes/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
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
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    return { items: listCategories(auth.ctx.db) };
  });
  app.post("/v1/t/:slug/admin/categories", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { name?: string; parentId?: string };
    return createCategory(auth.ctx.db, clock, body.name ?? "", body.parentId ?? null, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/categories/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { name?: string };
    auth.ctx.db.run("UPDATE categories SET name = COALESCE(?, name) WHERE id = ?", [body.name ?? null, id]);
    return auth.ctx.db.get("SELECT * FROM categories WHERE id = ?", [id]);
  });

  app.get("/v1/t/:slug/admin/price-lists", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    const { limit, offset } = parseLimitOffset(request.query as Record<string, unknown>);
    return listPriceLists(auth.ctx.db, limit, offset);
  });
  app.post("/v1/t/:slug/admin/price-lists", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    return createPriceList(auth.ctx.db, clock, request.body as never, auth.user.id);
  });
  app.patch("/v1/t/:slug/admin/price-lists/:id", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    return updatePriceList(auth.ctx.db, clock, id, request.body as Record<string, unknown>, auth.user.id);
  });
  app.get("/v1/t/:slug/admin/price-lists/:id/items", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, staffAdmin)!;
    return { items: listPriceListItems(auth.ctx.db, id) };
  });
  app.post("/v1/t/:slug/admin/price-lists/:id/items", async (request) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    requireCsrf(request, auth.csrf);
    return { items: upsertPriceListItem(auth.ctx.db, clock, id, request.body as never, auth.user.id) };
  });
  app.get("/v1/t/:slug/admin/audit-events", async (request) => {
    const { slug } = request.params as { slug: string };
    const auth = requireApiAuth(request, slug, adminOnly)!;
    const { limit, offset } = parseLimitOffset(request.query as Record<string, unknown>);
    return listAuditEvents(auth.ctx.db, limit, offset);
  });

  registerPages(app, {
    config,
    clock,
    platform,
    router,
    throttle,
    resolveTenant,
    notFoundTenant,
  });

  app.decorate("foundry", { platform, router, registeredApi, clock });

  app.addHook("onClose", async () => {
    router.closeAll();
    platform.close();
  });

  return app;
}
