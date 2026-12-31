import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Clock } from "../clock.js";
import type { AppConfig } from "../config.js";
import type { ConnectionRouter, TenantContext } from "../db/router.js";
import type { SqliteDb } from "../db/sqlite.js";
import { AppError, GENERIC_AUTH_FAILURE } from "../errors.js";
import { asString } from "../http/parse.js";
import { cookieOptions, sessionCookieName } from "../http/cookies.js";
import { formatMilli, parseQtyToMilli } from "../qty.js";
import { formatMoney, priceSourceLabel } from "../money.js";
import {
  createCompany,
  createLocation,
  getCompany,
  listCompanies,
  listCompanyPaymentTerms,
  listLocations,
  setCompanyPaymentTerms,
} from "../modules/accounts/service.js";
import { listAuditEvents } from "../modules/audit/service.js";
import { createUser, listUsers, loadSession, login, logout, setUserPassword, setUserStatus } from "../modules/auth/service.js";
import type { LoginThrottle } from "../modules/auth/throttle.js";
import { loadDocument, saveDocument } from "../modules/catalog/documents.js";
import { catalogFacets, searchSkus } from "../modules/catalog/search.js";
import { createSku, getSku, skuDetail, updateSku, upsertSkuUom } from "../modules/catalog/service.js";
import {
  addCartLine,
  deleteCartLine,
  updateCartLine,
  viewCart,
} from "../modules/ordering/cart.js";
import {
  assertOrderVisible,
  changeOrderStatus,
  listOrders,
  quoteRfq,
  respondToQuote,
  submitCheckout,
} from "../modules/ordering/orders.js";
import {
  addValidQuickRows,
  parseQuickCsv,
  parseQuickText,
  previewQuickOrder,
} from "../modules/ordering/quick-order.js";
import { createPriceList, listPriceLists, upsertPriceListItem } from "../modules/pricing/service.js";
import type { UserRecord } from "../platform/types.js";
import { escapeHtml, layout } from "./html.js";
import { collectAttrFilters } from "../http/parse.js";
import { viewerOf } from "../http/viewer.js";

type PageDeps = {
  config: AppConfig;
  clock: Clock;
  platform: SqliteDb;
  router: ConnectionRouter;
  throttle: LoginThrottle;
  resolveTenant: (slug: string) => TenantContext | null;
  notFoundTenant: (request: FastifyRequest, reply: FastifyReply) => unknown;
};

type PageAuth = { ctx: TenantContext; user: UserRecord; csrf: string; token: string };

export function registerPages(app: FastifyInstance, deps: PageDeps) {
  const { clock, config, throttle, resolveTenant, notFoundTenant } = deps;

  function loadPage(request: FastifyRequest, slug: string): PageAuth | null {
    const ctx = resolveTenant(slug);
    if (!ctx) return null;
    const token = request.cookies[sessionCookieName(slug)];
    const loaded = loadSession(ctx.db, clock, token);
    if (!loaded) return null;
    return { ctx, user: loaded.user, csrf: loaded.session.csrf_token, token: token! };
  }

  function requirePage(request: FastifyRequest, reply: FastifyReply, slug: string, roles?: UserRecord["role"][]): PageAuth | null {
    const ctx = resolveTenant(slug);
    if (!ctx) {
      notFoundTenant(request, reply);
      return null;
    }
    const auth = loadPage(request, slug);
    if (!auth) {
      reply.redirect(`/t/${slug}/login`);
      return null;
    }
    if (roles && !roles.includes(auth.user.role)) {
      reply.status(403).type("text/html").send(layout({ title: "Forbidden", slug, tenantName: ctx.tenant.name, user: { displayName: auth.user.display_name, role: auth.user.role }, csrf: auth.csrf, body: "<h1>Forbidden</h1><p>You cannot open this page.</p>" }));
      return null;
    }
    return auth;
  }

  function checkCsrf(request: FastifyRequest, csrf: string) {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (body._csrf !== csrf) throw new AppError(403, "csrf", "CSRF token mismatch.");
  }

  function send(reply: FastifyReply, html: string) {
    return reply.type("text/html").send(html);
  }

  app.get("/t/:slug/login", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const ctx = resolveTenant(slug);
    if (!ctx) return notFoundTenant(request, reply);
    return send(reply, layout({
      title: "Sign in",
      slug,
      tenantName: ctx.tenant.name,
      body: `<h1>Sign in</h1>
        <form method="post" action="/t/${escapeHtml(slug)}/login" class="stack">
          <label>Email <input name="email" type="email" autocomplete="username" required></label>
          <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
          <button type="submit">Sign in</button>
        </form>`,
    }));
  });

  app.post("/t/:slug/login", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const ctx = resolveTenant(slug);
    if (!ctx) return notFoundTenant(request, reply);
    const body = (request.body ?? {}) as { email?: string; password?: string };
    try {
      const result = await login(ctx.db, clock, throttle, slug, body.email ?? "", body.password ?? "");
      reply.setCookie(sessionCookieName(slug), result.token, cookieOptions(config.secureCookies));
      return reply.redirect(`/t/${slug}/catalog`);
    } catch (error) {
      const status = error instanceof AppError ? error.status : 401;
      const message = error instanceof AppError && error.status === 429 ? error.message : GENERIC_AUTH_FAILURE;
      return reply.status(status).type("text/html").send(layout({
        title: "Sign in",
        slug,
        tenantName: ctx.tenant.name,
        error: message,
        body: `<h1>Sign in</h1>
          <form method="post" action="/t/${escapeHtml(slug)}/login" class="stack">
            <label>Email <input name="email" type="email" required></label>
            <label>Password <input name="password" type="password" required></label>
            <button type="submit">Sign in</button>
          </form>`,
      }));
    }
  });

  app.post("/t/:slug/logout", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    logout(auth.ctx.db, auth.token);
    reply.clearCookie(sessionCookieName(slug), { path: "/" });
    return reply.redirect(`/t/${slug}/login`);
  });

  app.get("/t/:slug", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    return reply.redirect(`/t/${slug}/catalog`);
  });

  app.get("/t/:slug/catalog", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug);
    if (!auth) return;
    const query = request.query as Record<string, unknown>;
    const filters = collectAttrFilters(query);
    const result = searchSkus(auth.ctx.db, viewerOf(auth.user), {
      q: asString(query.q),
      category: asString(query.category),
      equals: filters.equals,
      ranges: filters.ranges,
      limit: 25,
      offset: 0,
    });
    const facets = catalogFacets(auth.ctx.db, result.matchedIds);
    const companies = auth.user.role === "buyer" ? [] : listCompanies(auth.ctx.db, 100, 0).items;
    const companyId = auth.user.role === "buyer" ? auth.user.company_id : asString(query.companyId) ?? (companies[0] ? String(companies[0].id) : null);
    const qty = parseQtyToMilli(asString(query.qty) ?? "1") ?? 1000;
    const uom = asString(query.uom) ?? "EA";
    const rows = result.items.map((sku) => {
      const detail = skuDetail(auth.ctx.db, auth.ctx.tenant.currency, String(sku.id), viewerOf(auth.user), {
        companyId,
        date: clock.today(),
        qtyMilli: qty,
      });
      const price = detail.prices.find((item) => item.uomCode === uom)?.resolution;
      const priceText = price && price.source !== "price_unavailable"
        ? `${formatMoney(price.unitPriceMinor, auth.ctx.tenant.currency)} · ${priceSourceLabel(price.source)}`
        : "Price on request";
      const attrs = detail.attributes.slice(0, 3).map((attr) => `${attr.label}: ${attr.value_text ?? formatMilli(Number(attr.value_number_milli ?? 0))}`).join("; ");
      return `<tr>
        <td><a href="/t/${escapeHtml(slug)}/catalog/${escapeHtml(sku.id)}">${escapeHtml(sku.sku)}</a></td>
        <td>${escapeHtml(sku.name)}</td>
        <td>${escapeHtml(sku.manufacturer_part_number)}</td>
        <td>${escapeHtml(attrs)}</td>
        <td>${escapeHtml(priceText)}</td>
      </tr>`;
    }).join("");
    const facetHtml = facets.map((facet) => `<fieldset><legend>${escapeHtml(facet.label)}</legend>
      ${facet.values.map((value) => `<label><input type="checkbox" name="attr.${escapeHtml(facet.code)}" value="${escapeHtml(value.value)}"> ${escapeHtml(value.value)} (${value.count})</label>`).join("")}
    </fieldset>`).join("");
    const companySelect = auth.user.role !== "buyer"
      ? `<label>Company <select name="companyId">${companies.map((company) => `<option value="${escapeHtml(company.id)}" ${String(company.id) === companyId ? "selected" : ""}>${escapeHtml(company.name)}</option>`).join("")}</select></label>`
      : "";
    return send(reply, layout({
      title: "Catalog",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Catalog</h1>
        <div class="grid-2">
          <form method="get" action="/t/${escapeHtml(slug)}/catalog" class="stack">
            <label>Search <input name="q" value="${escapeHtml(asString(query.q) ?? "")}"></label>
            <label>UOM <input name="uom" value="${escapeHtml(uom)}"></label>
            <label>Quantity <input name="qty" value="${escapeHtml(asString(query.qty) ?? "1")}"></label>
            ${companySelect}
            ${facetHtml}
            <button type="submit">Apply filters</button>
          </form>
          <div class="table-wrap"><table>
            <thead><tr><th>SKU</th><th>Name</th><th>Manufacturer PN</th><th>Attributes</th><th>Price</th></tr></thead>
            <tbody>${rows}</tbody>
          </table></div>
        </div>`,
    }));
  });

  app.get("/t/:slug/catalog/:skuId", async (request, reply) => {
    const { slug, skuId } = request.params as { slug: string; skuId: string };
    const auth = requirePage(request, reply, slug);
    if (!auth) return;
    const query = request.query as Record<string, unknown>;
    const companies = auth.user.role === "buyer" ? [] : listCompanies(auth.ctx.db, 100, 0).items;
    const companyId = auth.user.role === "buyer" ? auth.user.company_id : asString(query.companyId) ?? (companies[0] ? String(companies[0].id) : null);
    const qty = parseQtyToMilli(asString(query.qty) ?? "1") ?? 1000;
    try {
      const detail = skuDetail(auth.ctx.db, auth.ctx.tenant.currency, skuId, viewerOf(auth.user), { companyId, date: clock.today(), qtyMilli: qty });
      const uomRows = detail.uoms.map((uom) => {
        const price = detail.prices.find((item) => item.uomCode === uom.uom_code)?.resolution;
        const priceText = price && price.source !== "price_unavailable"
          ? `${formatMoney(price.unitPriceMinor, auth.ctx.tenant.currency)} · ${priceSourceLabel(price.source)}`
          : "Price on request";
        return `<tr><td>${escapeHtml(uom.uom_code)}</td><td>${escapeHtml(formatMilli(uom.factor_to_base_milli))} ${escapeHtml(detail.sku.base_uom_code)}</td><td>${uom.sellable ? "Yes" : "No"}</td><td>${escapeHtml(priceText)}</td></tr>`;
      }).join("");
      const addForm = auth.user.role === "buyer"
        ? `<form method="post" action="/t/${escapeHtml(slug)}/cart/lines" class="stack">
            <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
            <input type="hidden" name="skuId" value="${escapeHtml(skuId)}">
            <label>UOM <select name="uomCode">${detail.uoms.filter((u) => u.sellable).map((u) => `<option>${escapeHtml(u.uom_code)}</option>`).join("")}</select></label>
            <label>Quantity <input name="qty" value="1" required></label>
            <button type="submit">Add to cart</button>
          </form>`
        : "";
      return send(reply, layout({
        title: String(detail.sku.sku),
        slug,
        tenantName: auth.ctx.tenant.name,
        user: { displayName: auth.user.display_name, role: auth.user.role },
        csrf: auth.csrf,
        body: `<h1>${escapeHtml(detail.sku.sku)} · ${escapeHtml(detail.sku.name)}</h1>
          <p>${escapeHtml(detail.sku.description)}</p>
          <h2>Attributes</h2>
          <ul>${detail.attributes.map((attr) => `<li>${escapeHtml(attr.label)}: ${escapeHtml(attr.value_text ?? formatMilli(Number(attr.value_number_milli ?? 0)))}</li>`).join("")}</ul>
          <h2>UOMs</h2>
          <div class="table-wrap"><table><thead><tr><th>UOM</th><th>Factor to base</th><th>Sellable</th><th>Price</th></tr></thead><tbody>${uomRows}</tbody></table></div>
          <form method="get" class="stack"><label>Quantity <input name="qty" value="${escapeHtml(asString(query.qty) ?? "1")}"></label><button type="submit">Update price</button></form>
          <h2>Cross-references</h2>
          <ul>${detail.crossReferences.map((ref) => `<li>${escapeHtml(ref.kind)}: ${escapeHtml(ref.part_number)}</li>`).join("")}</ul>
          <h2>Documents</h2>
          <ul>${detail.documents.map((doc) => `<li><a href="/t/${escapeHtml(slug)}/documents/${escapeHtml(doc.id)}">${escapeHtml(doc.title)}</a></li>`).join("")}</ul>
          ${addForm}`,
      }));
    } catch (error) {
      if (error instanceof AppError && error.status === 404) return notFoundTenant(request, reply);
      throw error;
    }
  });

  app.get("/t/:slug/documents/:documentId", async (request, reply) => {
    const { slug, documentId } = request.params as { slug: string; documentId: string };
    const auth = requirePage(request, reply, slug);
    if (!auth) return;
    try {
      const doc = loadDocument(auth.ctx.db, auth.ctx.fileRoot, documentId);
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Disposition", `${doc.cad ? "attachment" : "inline"}; filename="${doc.row.original_filename}"`);
      return reply.type(doc.row.content_type).send(doc.bytes);
    } catch {
      return notFoundTenant(request, reply);
    }
  });

  app.post("/t/:slug/cart/lines", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { skuId?: string; uomCode?: string; qty?: string };
    const qtyMilli = parseQtyToMilli(body.qty ?? "");
    if (!qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    addCartLine(auth.ctx.db, clock, auth.user.id, { skuId: body.skuId ?? "", uomCode: (body.uomCode ?? "EA").toUpperCase(), qtyMilli });
    return reply.redirect(`/t/${slug}/cart`);
  });

  app.get("/t/:slug/quick-order", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    const rows = Array.from({ length: 10 }, (_, i) => `<tr>
      <td><label class="muted">Part number ${i + 1}<input name="part_${i}"></label></td>
      <td><label class="muted">Quantity ${i + 1}<input name="qty_${i}"></label></td>
      <td><label class="muted">UOM ${i + 1}<input name="uom_${i}"></label></td>
    </tr>`).join("");
    return send(reply, layout({
      title: "Quick order",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Quick order</h1>
        <form method="post" action="/t/${escapeHtml(slug)}/quick-order/preview">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <div class="table-wrap"><table><thead><tr><th>Part number</th><th>Quantity</th><th>UOM</th></tr></thead><tbody>${rows}</tbody></table></div>
          <label>Bulk paste <textarea id="paste" name="paste" rows="6" cols="40"></textarea></label>
          <button type="button" data-paste-target="paste">Paste from clipboard</button>
          <button type="submit">Preview</button>
        </form>
        <form method="post" action="/t/${escapeHtml(slug)}/quick-order/preview" enctype="multipart/form-data" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>CSV upload <input type="file" name="csv" accept=".csv,text/csv"></label>
          <button type="submit">Preview CSV</button>
        </form>`,
    }));
  });

  async function readQuickRows(request: FastifyRequest): Promise<{ rows: ReturnType<typeof parseQuickText>; bytes: number }> {
    const ctype = String(request.headers["content-type"] ?? "");
    if (ctype.includes("multipart/form-data")) {
      const file = await request.file();
      if (!file) return { rows: [], bytes: 0 };
      const buf = await file.toBuffer();
      return { rows: parseQuickCsv(buf.toString("utf8")), bytes: buf.length };
    }
    const body = (request.body ?? {}) as Record<string, string>;
    const typed = [];
    for (let i = 0; i < 10; i += 1) {
      const partNumber = body[`part_${i}`] ?? "";
      const quantity = body[`qty_${i}`] ?? "";
      if (!partNumber && !quantity) continue;
      typed.push({ partNumber, quantity, uom: body[`uom_${i}`] || undefined });
    }
    const paste = body.paste ? parseQuickText(body.paste) : [];
    const rows = [...typed, ...paste];
    return { rows, bytes: Buffer.byteLength(JSON.stringify(body)) };
  }

  app.post("/t/:slug/quick-order/preview", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    if (!String(request.headers["content-type"] ?? "").includes("multipart/form-data")) checkCsrf(request, auth.csrf);
    const parsed = await readQuickRows(request);
    const preview = previewQuickOrder(auth.ctx.db, auth.ctx.tenant.currency, viewerOf(auth.user), parsed.rows, clock.today());
    const hidden = preview.map((row, i) => `<input type="hidden" name="part_${i}" value="${escapeHtml(row.partNumber)}">
      <input type="hidden" name="qty_${i}" value="${escapeHtml(row.quantity)}">
      <input type="hidden" name="uom_${i}" value="${escapeHtml(row.uom)}">`).join("");
    return send(reply, layout({
      title: "Quick order preview",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Quick order preview</h1>
        <div class="table-wrap"><table><thead><tr><th>Part number</th><th>Quantity</th><th>UOM</th><th>Status</th><th>Price</th></tr></thead>
        <tbody>${preview.map((row) => `<tr><td>${escapeHtml(row.partNumber)}</td><td>${escapeHtml(row.quantity)}</td><td>${escapeHtml(row.uom)}</td><td>${escapeHtml(row.status)}</td><td>${row.unitPriceMinor !== undefined ? escapeHtml(formatMoney(row.unitPriceMinor, auth.ctx.tenant.currency)) : ""}</td></tr>`).join("")}</tbody></table></div>
        <form method="post" action="/t/${escapeHtml(slug)}/quick-order/add">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <input type="hidden" name="count" value="${preview.length}">
          ${hidden}
          <button type="submit">Add valid rows to cart</button>
        </form>`,
    }));
  });

  app.post("/t/:slug/quick-order/add", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as Record<string, string>;
    const count = Number(body.count ?? 0);
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      rows.push({ partNumber: body[`part_${i}`] ?? "", quantity: body[`qty_${i}`] ?? "", uom: body[`uom_${i}`] || undefined });
    }
    const preview = previewQuickOrder(auth.ctx.db, auth.ctx.tenant.currency, viewerOf(auth.user), rows, clock.today());
    addValidQuickRows(auth.ctx.db, clock, auth.user.id, preview);
    return reply.redirect(`/t/${slug}/cart`);
  });

  app.get("/t/:slug/cart", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    const cart = viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
    const rows = cart.lines.map((line) => `<tr>
      <td>${escapeHtml(line.sku)}</td>
      <td>${escapeHtml(line.name)}${line.discontinued ? " (discontinued)" : ""}</td>
      <td>
        <form method="post" action="/t/${escapeHtml(slug)}/cart/lines/${escapeHtml(line.id)}">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>UOM <select name="uomCode">${line.sellableUoms.map((uom) => `<option ${uom.uom_code === line.uomCode ? "selected" : ""}>${escapeHtml(uom.uom_code)}</option>`).join("")}</select></label>
          <label>Quantity <input name="qty" value="${escapeHtml(formatMilli(line.qtyMilli))}"></label>
          <button type="submit">Update</button>
        </form>
      </td>
      <td>${line.unitPriceMinor !== null ? escapeHtml(formatMoney(line.unitPriceMinor, cart.currency)) : "Price on request"} · ${escapeHtml(priceSourceLabel(line.priceSource))}</td>
      <td>${line.lineTotalMinor !== null ? escapeHtml(formatMoney(line.lineTotalMinor, cart.currency)) : ""}</td>
      <td>${line.baseQtyMilli !== null ? `${escapeHtml(formatMilli(line.baseQtyMilli))} ${escapeHtml(line.baseUomCode)}` : ""}</td>
    </tr>`).join("");
    return send(reply, layout({
      title: "Cart",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Cart</h1>
        <div class="table-wrap"><table><thead><tr><th>SKU</th><th>Name</th><th>UOM / qty</th><th>Unit price</th><th>Line total</th><th>Base qty</th></tr></thead><tbody>${rows}</tbody></table></div>
        <p>Subtotal: ${escapeHtml(formatMoney(cart.subtotalMinor, cart.currency))}</p>
        <p><a href="/t/${escapeHtml(slug)}/checkout">Checkout</a></p>`,
    }));
  });

  app.post("/t/:slug/cart/lines/:lineId", async (request, reply) => {
    const { slug, lineId } = request.params as { slug: string; lineId: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { uomCode?: string; qty?: string };
    const qtyMilli = parseQtyToMilli(body.qty ?? "");
    if (!qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    updateCartLine(auth.ctx.db, clock, auth.user.id, lineId, { uomCode: body.uomCode, qtyMilli });
    return reply.redirect(`/t/${slug}/cart`);
  });

  app.get("/t/:slug/checkout", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    const cart = viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
    const locations = listLocations(auth.ctx.db, auth.user.company_id!, true);
    const terms = listCompanyPaymentTerms(auth.ctx.db, auth.user.company_id!);
    return send(reply, layout({
      title: "Checkout",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Checkout</h1>
        <form method="post" action="/t/${escapeHtml(slug)}/checkout/review" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <fieldset>
            <legend>Submission type</legend>
            <label><input type="radio" name="kind" value="order" checked> Submit order</label>
            <label><input type="radio" name="kind" value="rfq"> Request quote (RFQ)</label>
          </fieldset>
          <label>PO number <input name="poNumber" maxlength="50"></label>
          <label>Ship to <select name="locationId" required>${locations.map((loc) => `<option value="${escapeHtml(loc.id)}">${escapeHtml(loc.name)}</option>`).join("")}</select></label>
          <label>Payment terms <select name="paymentTermsCode">${terms.map((term) => `<option value="${escapeHtml(term.code)}">${escapeHtml(term.label)}</option>`).join("")}</select></label>
          <label>Requested date <input type="date" name="requestedDate"></label>
          <label>Notes <textarea name="notes" maxlength="1000"></textarea></label>
          <button type="submit">Review</button>
        </form>
        <p>Cart lines: ${cart.lines.length}. Subtotal: ${escapeHtml(formatMoney(cart.subtotalMinor, cart.currency))}</p>`,
    }));
  });

  app.post("/t/:slug/checkout/review", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as Record<string, string>;
    const cart = viewCart(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, clock.today());
    return send(reply, layout({
      title: "Review",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Review</h1>
        <p>Kind: ${escapeHtml(body.kind)}</p>
        <p>PO number: ${escapeHtml(body.poNumber)}</p>
        <p>Ship to: ${escapeHtml(body.locationId)}</p>
        <p>Payment terms: ${escapeHtml(body.paymentTermsCode)}</p>
        <div class="table-wrap"><table><thead><tr><th>SKU</th><th>Qty</th><th>Price</th></tr></thead>
        <tbody>${cart.lines.map((line) => `<tr><td>${escapeHtml(line.sku)}</td><td>${escapeHtml(formatMilli(line.qtyMilli))} ${escapeHtml(line.uomCode)}</td><td>${escapeHtml(priceSourceLabel(line.priceSource))}</td></tr>`).join("")}</tbody></table></div>
        <p>Subtotal: ${escapeHtml(formatMoney(cart.subtotalMinor, cart.currency))}</p>
        <form method="post" action="/t/${escapeHtml(slug)}/checkout/submit" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <input type="hidden" name="kind" value="${escapeHtml(body.kind)}">
          <input type="hidden" name="poNumber" value="${escapeHtml(body.poNumber)}">
          <input type="hidden" name="locationId" value="${escapeHtml(body.locationId)}">
          <input type="hidden" name="paymentTermsCode" value="${escapeHtml(body.paymentTermsCode)}">
          <input type="hidden" name="requestedDate" value="${escapeHtml(body.requestedDate)}">
          <input type="hidden" name="notes" value="${escapeHtml(body.notes)}">
          <input type="hidden" name="submissionToken" value="${escapeHtml(cart.submissionToken)}">
          <button type="submit">${body.kind === "rfq" ? "Submit RFQ" : "Place order"}</button>
        </form>`,
    }));
  });

  app.post("/t/:slug/checkout/submit", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as Record<string, string>;
    try {
      const order = submitCheckout(auth.ctx.db, clock, auth.ctx.tenant.currency, auth.user, {
        kind: body.kind === "rfq" ? "rfq" : "order",
        poNumber: body.poNumber ?? "",
        locationId: body.locationId ?? "",
        paymentTermsCode: body.paymentTermsCode ?? "",
        requestedDate: body.requestedDate ?? "",
        notes: body.notes ?? "",
        submissionToken: body.submissionToken ?? "",
      });
      return reply.redirect(`/t/${slug}/orders/${String(order!.id)}`);
    } catch (error) {
      const message = error instanceof AppError ? error.message : "Checkout failed.";
      return reply.status(error instanceof AppError ? error.status : 400).type("text/html").send(layout({
        title: "Checkout",
        slug,
        tenantName: auth.ctx.tenant.name,
        user: { displayName: auth.user.display_name, role: auth.user.role },
        csrf: auth.csrf,
        error: message,
        body: `<p><a href="/t/${escapeHtml(slug)}/checkout">Back to checkout</a></p>`,
      }));
    }
  });

  function ordersPage(kind: "order" | "rfq", title: string) {
    app.get(`/t/:slug/${kind === "order" ? "orders" : "quotes"}`, async (request, reply) => {
      const { slug } = request.params as { slug: string };
      const auth = requirePage(request, reply, slug);
      if (!auth) return;
      const list = listOrders(auth.ctx.db, viewerOf(auth.user), { kind, limit: 50, offset: 0 });
      return send(reply, layout({
        title,
        slug,
        tenantName: auth.ctx.tenant.name,
        user: { displayName: auth.user.display_name, role: auth.user.role },
        csrf: auth.csrf,
        body: `<h1>${escapeHtml(title)}</h1>
          <div class="table-wrap"><table><thead><tr><th>Number</th><th>Status</th><th>PO number</th></tr></thead>
          <tbody>${list.items.map((order) => `<tr><td><a href="/t/${escapeHtml(slug)}/orders/${escapeHtml(order.id)}">${escapeHtml(order.number)}</a></td><td>${escapeHtml(order.status)}</td><td>${escapeHtml(order.po_number)}</td></tr>`).join("")}</tbody></table></div>`,
      }));
    });
  }
  ordersPage("order", "My orders");
  ordersPage("rfq", "My quotes");

  app.get("/t/:slug/orders/:orderId", async (request, reply) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = requirePage(request, reply, slug);
    if (!auth) return;
    try {
      const order = assertOrderVisible(auth.ctx.db, orderId, viewerOf(auth.user));
      const staff = auth.user.role !== "buyer";
      const actions = staff
        ? `<form method="post" action="/t/${escapeHtml(slug)}/orders/${escapeHtml(orderId)}/status" class="stack">
            <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
            <label>Status <input name="status"></label>
            <label>Note <input name="note"></label>
            <button type="submit">Update status</button>
          </form>`
        : order.kind === "rfq" && order.status === "quoted"
          ? `<form method="post" action="/t/${escapeHtml(slug)}/orders/${escapeHtml(orderId)}/quote-response" class="stack">
              <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
              <button name="decision" value="accept" type="submit">Accept quote</button>
              <button name="decision" value="decline" type="submit">Decline quote</button>
            </form>`
          : "";
      return send(reply, layout({
        title: String(order.number),
        slug,
        tenantName: auth.ctx.tenant.name,
        user: { displayName: auth.user.display_name, role: auth.user.role },
        csrf: auth.csrf,
        body: `<h1>${escapeHtml(order.number)}</h1>
          <p>Status: ${escapeHtml(order.status)}</p>
          <p>PO number: ${escapeHtml(order.po_number)}</p>
          <div class="table-wrap"><table><thead><tr><th>SKU</th><th>Qty</th><th>Source</th><th>Total</th></tr></thead>
          <tbody>${(order.lines as Record<string, unknown>[]).map((line) => `<tr><td>${escapeHtml(line.sku_snapshot)}</td><td>${escapeHtml(formatMilli(Number(line.qty_milli)))} ${escapeHtml(line.uom_code)}</td><td>${escapeHtml(priceSourceLabel(String(line.price_source ?? "")))}</td><td>${line.line_total_minor !== null ? escapeHtml(formatMoney(Number(line.line_total_minor), String(order.currency))) : "Price on request"}</td></tr>`).join("")}</tbody></table></div>
          ${actions}`,
      }));
    } catch {
      return notFoundTenant(request, reply);
    }
  });

  app.post("/t/:slug/orders/:orderId/status", async (request, reply) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { status?: string; note?: string };
    changeOrderStatus(auth.ctx.db, clock, orderId, body.status ?? "", body.note ?? null, auth.user.id);
    return reply.redirect(`/t/${slug}/orders/${orderId}`);
  });

  app.post("/t/:slug/orders/:orderId/quote-response", async (request, reply) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { decision?: "accept" | "decline" };
    respondToQuote(auth.ctx.db, clock, orderId, body.decision === "decline" ? "decline" : "accept", auth.user);
    return reply.redirect(`/t/${slug}/orders/${orderId}`);
  });

  app.get("/t/:slug/admin", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    return send(reply, layout({
      title: "Admin",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Admin</h1>
        <ul>
          <li><a href="/t/${escapeHtml(slug)}/admin/companies">Companies</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/users">Buyers & staff</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/catalog">Catalog</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/pricing">Pricing</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/orders">Orders</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/rfqs">RFQs</a></li>
          ${auth.user.role === "distributor_admin" ? `<li><a href="/t/${escapeHtml(slug)}/admin/audit">Audit log</a></li>` : ""}
        </ul>`,
    }));
  });

  app.get("/t/:slug/admin/companies", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const companies = listCompanies(auth.ctx.db, 100, 0);
    const form = auth.user.role === "distributor_admin"
      ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/companies" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Account number <input name="accountNumber" required></label>
          <label>Name <input name="name" required></label>
          <button type="submit">Create company</button>
        </form>`
      : "<p>Read-only</p>";
    return send(reply, layout({
      title: "Companies",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Companies</h1>${form}
        <div class="table-wrap"><table><thead><tr><th>Account</th><th>Name</th><th>Status</th></tr></thead>
        <tbody>${companies.items.map((company) => `<tr><td><a href="/t/${escapeHtml(slug)}/admin/companies/${escapeHtml(company.id)}">${escapeHtml(company.account_number)}</a></td><td>${escapeHtml(company.name)}</td><td>${escapeHtml(company.status)}</td></tr>`).join("")}</tbody></table></div>`,
    }));
  });

  app.post("/t/:slug/admin/companies", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { accountNumber?: string; name?: string };
    createCompany(auth.ctx.db, clock, { accountNumber: body.accountNumber ?? "", name: body.name ?? "" }, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/companies`);
  });

  app.get("/t/:slug/admin/companies/:id", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const company = getCompany(auth.ctx.db, id);
    if (!company) return notFoundTenant(request, reply);
    const locations = listLocations(auth.ctx.db, id);
    const form = auth.user.role === "distributor_admin"
      ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/companies/${escapeHtml(id)}/locations" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Kind <select name="kind"><option value="branch">branch</option><option value="job_site">job_site</option></select></label>
          <label>Code <input name="code" required></label>
          <label>Name <input name="name" required></label>
          <label>Address <input name="addressLine1" required></label>
          <label>City <input name="city" required></label>
          <label>Region <input name="region" required></label>
          <label>Postal code <input name="postalCode" required></label>
          <label>Country <input name="country" value="US" required></label>
          <button type="submit">Add location</button>
        </form>
        <form method="post" action="/t/${escapeHtml(slug)}/admin/companies/${escapeHtml(id)}/payment-terms" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Allowed terms (comma-separated) <input name="codes" value="NET_30"></label>
          <button type="submit">Save payment terms</button>
        </form>`
      : "<p>Read-only</p>";
    return send(reply, layout({
      title: String(company.name),
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>${escapeHtml(company.name)}</h1>${form}
        <ul>${locations.map((loc) => `<li>${escapeHtml(loc.code)} · ${escapeHtml(loc.name)} · ${escapeHtml(loc.kind)}</li>`).join("")}</ul>`,
    }));
  });

  app.post("/t/:slug/admin/companies/:id/locations", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    createLocation(auth.ctx.db, clock, id, {
      kind: body.kind === "job_site" ? "job_site" : "branch",
      code: body.code ?? "",
      name: body.name ?? "",
      addressLine1: body.addressLine1 ?? "",
      city: body.city ?? "",
      region: body.region ?? "",
      postalCode: body.postalCode ?? "",
      country: body.country ?? "US",
    }, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/companies/${id}`);
  });

  app.post("/t/:slug/admin/companies/:id/payment-terms", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { codes?: string };
    setCompanyPaymentTerms(auth.ctx.db, clock, id, (body.codes ?? "").split(",").map((code) => code.trim()).filter(Boolean), auth.user.id);
    return reply.redirect(`/t/${slug}/admin/companies/${id}`);
  });

  app.get("/t/:slug/admin/users", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const users = listUsers(auth.ctx.db, 100, 0);
    const companies = listCompanies(auth.ctx.db, 100, 0).items;
    const form = auth.user.role === "distributor_admin"
      ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/users" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Email <input name="email" type="email" required></label>
          <label>Display name <input name="displayName" required></label>
          <label>Password <input name="password" type="password" minlength="12" required></label>
          <label>Role <select name="role"><option>buyer</option><option>distributor_staff</option><option>distributor_admin</option></select></label>
          <label>Company <select name="companyId"><option value="">None</option>${companies.map((company) => `<option value="${escapeHtml(company.id)}">${escapeHtml(company.name)}</option>`).join("")}</select></label>
          <button type="submit">Create user</button>
        </form>`
      : "<p>Read-only</p>";
    return send(reply, layout({
      title: "Buyers & staff",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Buyers & staff</h1>${form}
        <div class="table-wrap"><table><thead><tr><th>Email</th><th>Role</th><th>Status</th></tr></thead>
        <tbody>${users.items.map((user) => `<tr><td>${escapeHtml(user.email)}</td><td>${escapeHtml(user.role)}</td><td>${escapeHtml(user.status)}</td></tr>`).join("")}</tbody></table></div>`,
    }));
  });

  app.post("/t/:slug/admin/users", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = request.body as { email: string; displayName: string; password: string; role: UserRecord["role"]; companyId?: string };
    await createUser(auth.ctx.db, clock, {
      email: body.email,
      displayName: body.displayName,
      password: body.password,
      role: body.role,
      companyId: body.companyId || null,
      actorUserId: auth.user.id,
    });
    return reply.redirect(`/t/${slug}/admin/users`);
  });

  app.get("/t/:slug/admin/catalog", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const result = searchSkus(auth.ctx.db, viewerOf(auth.user), { equals: {}, ranges: {}, limit: 50, offset: 0 });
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
    return send(reply, layout({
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
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    const sku = createSku(auth.ctx.db, clock, {
      sku: body.sku ?? "",
      name: body.name ?? "",
      description: body.description ?? "",
      manufacturerName: body.manufacturerName ?? "",
      manufacturerPartNumber: body.manufacturerPartNumber ?? "",
      baseUomCode: "EA",
      defaultSellUomCode: "EA",
    }, auth.user.id);
    upsertSkuUom(auth.ctx.db, clock, String(sku!.id), {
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
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const sku = getSku(auth.ctx.db, id);
    if (!sku) return notFoundTenant(request, reply);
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
        </form>`
      : "<p>Read-only</p>";
    return send(reply, layout({
      title: String(sku.sku),
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>${escapeHtml(sku.sku)}</h1>${form}`,
    }));
  });

  app.post("/t/:slug/admin/catalog/:id", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    updateSku(auth.ctx.db, clock, id, request.body as Record<string, unknown>, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/catalog/${id}`);
  });

  app.post("/t/:slug/admin/catalog/:id/uoms", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    upsertSkuUom(auth.ctx.db, clock, id, {
      uomCode: (body.uomCode ?? "EA").toUpperCase(),
      factorToBaseMilli: Number(body.factorToBaseMilli ?? 1000),
      sellable: true,
      minQtyMilli: 1000,
      qtyIncrementMilli: 1000,
    }, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/catalog/${id}`);
  });

  app.post("/t/:slug/admin/catalog/:id/documents", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    const file = await request.file();
    if (!file) throw new AppError(400, "file_required", "File is required.");
    const csrfField = file.fields._csrf as { value?: string } | undefined;
    if (csrfField?.value !== auth.csrf) throw new AppError(403, "csrf", "CSRF token mismatch.");
    const bytes = await file.toBuffer();
    const kind = ((file.fields.kind as { value?: string } | undefined)?.value ?? "other") as "spec_sheet" | "sds" | "cad" | "other";
    const title = (file.fields.title as { value?: string } | undefined)?.value ?? file.filename;
    saveDocument(auth.ctx.db, clock, auth.ctx.fileRoot, {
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
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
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
    return send(reply, layout({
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
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    try {
      createPriceList(auth.ctx.db, clock, {
        name: body.name ?? "",
        kind: (body.kind as "list" | "break" | "contract") ?? "list",
        companyId: body.companyId || null,
        effectiveFrom: body.effectiveFrom ?? clock.today(),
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
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    try {
      upsertPriceListItem(auth.ctx.db, clock, body.priceListId ?? "", {
        skuId: body.skuId ?? "",
        uomCode: body.uomCode ?? "EA",
        minQtyMilli: Number(body.minQtyMilli ?? 1000),
        unitPriceMinor: Number(body.unitPriceMinor ?? 0),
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
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const list = listOrders(auth.ctx.db, viewerOf(auth.user), { kind: "order", limit: 50, offset: 0 });
    return send(reply, layout({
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
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const list = listOrders(auth.ctx.db, viewerOf(auth.user), { kind: "rfq", limit: 50, offset: 0 });
    return send(reply, layout({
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
    const auth = requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    quoteRfq(auth.ctx.db, clock, body.orderId ?? "", {
      lines: [{ lineId: body.lineId ?? "", quotedUnitPriceMinor: Number(body.quotedUnitPriceMinor ?? 0) }],
    }, auth.user.id);
    return reply.redirect(`/t/${slug}/orders/${body.orderId}`);
  });

  app.get("/t/:slug/admin/audit", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    const events = listAuditEvents(auth.ctx.db, 100, 0);
    return send(reply, layout({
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
