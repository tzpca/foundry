import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError, GENERIC_AUTH_FAILURE } from "../errors.js";
import { asString, collectAttrFilters } from "../http/parse.js";
import { cookieOptions, sessionCookieName } from "../http/cookies.js";
import { viewerOf } from "../http/viewer.js";
import { formatMoney, priceSourceLabel } from "../money.js";
import { getLocation, listCompanies, listCompanyPaymentTerms, listLocations } from "../modules/accounts/service.js";
import { login, logout } from "../modules/auth/service.js";
import { loadDocument } from "../modules/catalog/documents.js";
import { searchCatalogFacets, searchSkus } from "../modules/catalog/search.js";
import { skuDetail } from "../modules/catalog/service.js";
import { addCartLine, isValidCartLocation, setCartLocation, updateCartLine, viewCart } from "../modules/ordering/cart.js";
import { submitCheckout } from "../modules/ordering/orders.js";
import { addValidQuickRows, assertQuickLimits, parseQuickCsv, parseQuickText, previewQuickOrder } from "../modules/ordering/quick-order.js";
import { formatMilli, parseQtyToMilli } from "../qty.js";
import { escapeHtml, layout } from "./html.js";
import type { PageRuntime } from "./page-runtime.js";

export function registerShopPages(app: FastifyInstance, rt: PageRuntime) {
  app.get("/t/:slug/login", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const ctx = rt.resolveTenant(slug);
    if (!ctx) return rt.notFoundTenant(request, reply);
    return rt.send(reply, layout({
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
    const ctx = rt.resolveTenant(slug);
    if (!ctx) return rt.notFoundTenant(request, reply);
    const body = (request.body ?? {}) as { email?: string; password?: string };
    try {
      const result = await login(ctx.db, rt.clock, rt.throttle, slug, body.email ?? "", body.password ?? "", request.ip);
      reply.setCookie(sessionCookieName(slug), result.token, cookieOptions(rt.config.secureCookies));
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
    const auth = rt.requirePage(request, reply, slug);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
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
    const auth = rt.requirePage(request, reply, slug);
    if (!auth) return;
    const query = request.query as Record<string, unknown>;
    const filters = collectAttrFilters(query);
    const searchInput = {
      q: asString(query.q),
      category: asString(query.category),
      equals: filters.equals,
      ranges: filters.ranges,
    };
    const result = searchSkus(
      auth.ctx.db,
      viewerOf(auth.user),
      { ...searchInput, limit: 25, offset: 0 },
      { omitMatchedIds: true },
    );
    const facets = searchCatalogFacets(auth.ctx.db, viewerOf(auth.user), searchInput);
    const companies = auth.user.role === "buyer" ? [] : listCompanies(auth.ctx.db, 100, 0).items;
    const companyId = auth.user.role === "buyer" ? auth.user.company_id : asString(query.companyId) ?? (companies[0] ? String(companies[0].id) : null);
    const qty = parseQtyToMilli(asString(query.qty) ?? "1") ?? 1000;
    const uom = asString(query.uom) ?? "EA";
    const rows = result.items.map((sku) => {
      const detail = skuDetail(auth.ctx.db, auth.ctx.tenant.currency, String(sku.id), viewerOf(auth.user), {
        companyId,
        date: rt.clock.today(),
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
    return rt.send(reply, layout({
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
    const auth = rt.requirePage(request, reply, slug);
    if (!auth) return;
    const query = request.query as Record<string, unknown>;
    const companies = auth.user.role === "buyer" ? [] : listCompanies(auth.ctx.db, 100, 0).items;
    const companyId = auth.user.role === "buyer" ? auth.user.company_id : asString(query.companyId) ?? (companies[0] ? String(companies[0].id) : null);
    const qty = parseQtyToMilli(asString(query.qty) ?? "1") ?? 1000;
    try {
      const detail = skuDetail(auth.ctx.db, auth.ctx.tenant.currency, skuId, viewerOf(auth.user), { companyId, date: rt.clock.today(), qtyMilli: qty });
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
      return rt.send(reply, layout({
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
      if (error instanceof AppError && error.status === 404) return rt.notFoundTenant(request, reply);
      throw error;
    }
  });

  app.get("/t/:slug/documents/:documentId", async (request, reply) => {
    const { slug, documentId } = request.params as { slug: string; documentId: string };
    const auth = rt.requirePage(request, reply, slug);
    if (!auth) return;
    try {
      const doc = loadDocument(auth.ctx.db, auth.ctx.fileRoot, documentId);
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Disposition", `${doc.cad ? "attachment" : "inline"}; filename="${doc.row.original_filename}"`);
      return reply.type(doc.row.content_type).send(doc.bytes);
    } catch {
      return rt.notFoundTenant(request, reply);
    }
  });

  app.post("/t/:slug/cart/lines", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { skuId?: string; uomCode?: string; qty?: string };
    const qtyMilli = parseQtyToMilli(body.qty ?? "");
    if (!qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    addCartLine(auth.ctx.db, rt.clock, auth.user.id, { skuId: body.skuId ?? "", uomCode: (body.uomCode ?? "EA").toUpperCase(), qtyMilli });
    return reply.redirect(`/t/${slug}/cart`);
  });

  app.get("/t/:slug/quick-order", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    const rows = Array.from({ length: 10 }, (_, i) => `<tr>
      <td><label class="muted">Part number ${i + 1}<input name="part_${i}"></label></td>
      <td><label class="muted">Quantity ${i + 1}<input name="qty_${i}"></label></td>
      <td><label class="muted">UOM ${i + 1}<input name="uom_${i}"></label></td>
    </tr>`).join("");
    return rt.send(reply, layout({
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
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    if (!String(request.headers["content-type"] ?? "").includes("multipart/form-data")) rt.checkCsrf(request, auth.csrf);
    const parsed = await readQuickRows(request);
    assertQuickLimits(parsed.rows, parsed.bytes);
    const preview = previewQuickOrder(auth.ctx.db, auth.ctx.tenant.currency, viewerOf(auth.user), parsed.rows, rt.clock.today());
    const hidden = preview.map((row, i) => `<input type="hidden" name="part_${i}" value="${escapeHtml(row.partNumber)}">
      <input type="hidden" name="qty_${i}" value="${escapeHtml(row.quantity)}">
      <input type="hidden" name="uom_${i}" value="${escapeHtml(row.uom)}">`).join("");
    return rt.send(reply, layout({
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
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as Record<string, string>;
    const count = Number(body.count ?? 0);
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      rows.push({ partNumber: body[`part_${i}`] ?? "", quantity: body[`qty_${i}`] ?? "", uom: body[`uom_${i}`] || undefined });
    }
    assertQuickLimits(rows, Buffer.byteLength(JSON.stringify(body)));
    const preview = previewQuickOrder(auth.ctx.db, auth.ctx.tenant.currency, viewerOf(auth.user), rows, rt.clock.today());
    addValidQuickRows(auth.ctx.db, rt.clock, auth.user.id, preview);
    return reply.redirect(`/t/${slug}/cart`);
  });

  app.get("/t/:slug/cart", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    const cart = viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
    const locations = listLocations(auth.ctx.db, auth.user.company_id!, true);
    const savedLocationId = cart.locationId;
    const locationOptions = `${savedLocationId ? "" : `<option value="">Select a ship-to location</option>`}${locations.map((loc) => `<option value="${escapeHtml(loc.id)}" ${String(loc.id) === savedLocationId ? "selected" : ""}>${escapeHtml(loc.name)}</option>`).join("")}`;
    const rows = cart.lines.map((line) => `<tr>
      <td>${escapeHtml(line.sku)}</td>
      <td>${escapeHtml(line.name)}${line.discontinued ? " (discontinued)" : ""}</td>
      <td>
        <form class="cart-line-form" method="post" action="/t/${escapeHtml(slug)}/cart/lines/${escapeHtml(line.id)}">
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
    return rt.send(reply, layout({
      title: "Cart",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Cart</h1>
        <form method="post" action="/t/${escapeHtml(slug)}/cart/location" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Ship to <select name="locationId">${locationOptions}</select></label>
          <button type="submit">Update ship-to</button>
        </form>
        <div class="table-wrap"><table><thead><tr><th>SKU</th><th>Name</th><th>UOM / qty</th><th>Unit price</th><th>Line total</th><th>Base qty</th></tr></thead><tbody>${rows}</tbody></table></div>
        <p>Subtotal: ${escapeHtml(formatMoney(cart.subtotalMinor, cart.currency))}</p>
        <p><a href="/t/${escapeHtml(slug)}/checkout">Checkout</a></p>`,
    }));
  });

  app.post("/t/:slug/cart/location", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { locationId?: unknown };
    setCartLocation(auth.ctx.db, rt.clock, auth.user, asString(body.locationId) ?? body.locationId);
    return reply.redirect(`/t/${slug}/cart`);
  });

  app.post("/t/:slug/cart/lines/:lineId", async (request, reply) => {
    const { slug, lineId } = request.params as { slug: string; lineId: string };
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { uomCode?: string; qty?: string };
    const qtyMilli = parseQtyToMilli(body.qty ?? "");
    if (!qtyMilli) throw new AppError(400, "invalid_quantity", "Quantity is invalid.");
    updateCartLine(auth.ctx.db, rt.clock, auth.user.id, lineId, { uomCode: body.uomCode, qtyMilli });
    return reply.redirect(`/t/${slug}/cart`);
  });

  app.get("/t/:slug/checkout", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    const saved = viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today());
    const locations = listLocations(auth.ctx.db, auth.user.company_id!, true);
    const selectedLocationId = saved.locationId && locations.some((loc) => String(loc.id) === saved.locationId)
      ? saved.locationId
      : (locations[0] ? String(locations[0].id) : null);
    const cart = viewCart(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, rt.clock.today(), { locationId: selectedLocationId });
    const terms = listCompanyPaymentTerms(auth.ctx.db, auth.user.company_id!);
    return rt.send(reply, layout({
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
          <label>Ship to <select name="locationId" required>${locations.map((loc) => `<option value="${escapeHtml(loc.id)}" ${String(loc.id) === selectedLocationId ? "selected" : ""}>${escapeHtml(loc.name)}</option>`).join("")}</select></label>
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
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as Record<string, string>;
    const postedLocationId = asString(body.locationId) ?? "";
    const locationValid = isValidCartLocation(auth.ctx.db, auth.user, postedLocationId);
    if (locationValid) setCartLocation(auth.ctx.db, rt.clock, auth.user, postedLocationId);
    const cart = viewCart(
      auth.ctx.db,
      rt.clock,
      auth.ctx.tenant.currency,
      auth.user,
      rt.clock.today(),
      locationValid ? undefined : { locationId: null },
    );
    const shipTo = locationValid ? getLocation(auth.ctx.db, postedLocationId) : null;
    const shipToLabel = shipTo ? String(shipTo.name) : postedLocationId;
    const reviewError = locationValid ? null : "Ship to must be an active location of your company.";
    return rt.send(reply, layout({
      title: "Review",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      error: reviewError,
      body: `<h1>Review</h1>
        <p>Kind: ${escapeHtml(body.kind)}</p>
        <p>PO number: ${escapeHtml(body.poNumber)}</p>
        <p>Ship to: ${escapeHtml(shipToLabel)}</p>
        <p>Payment terms: ${escapeHtml(body.paymentTermsCode)}</p>
        <div class="table-wrap"><table><thead><tr><th>SKU</th><th>Qty</th><th>Unit price</th><th>Line total</th></tr></thead>
        <tbody>${cart.lines.map((line) => `<tr><td>${escapeHtml(line.sku)}</td><td>${escapeHtml(formatMilli(line.qtyMilli))} ${escapeHtml(line.uomCode)}</td><td>${line.unitPriceMinor !== null ? escapeHtml(`${formatMoney(line.unitPriceMinor, cart.currency)} · ${priceSourceLabel(line.priceSource)}`) : "Price on request"}</td><td>${line.lineTotalMinor !== null ? escapeHtml(formatMoney(line.lineTotalMinor, cart.currency)) : ""}</td></tr>`).join("")}</tbody></table></div>
        <p>Subtotal: ${escapeHtml(formatMoney(cart.subtotalMinor, cart.currency))}</p>
        <form method="post" action="/t/${escapeHtml(slug)}/checkout/submit" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <input type="hidden" name="kind" value="${escapeHtml(body.kind)}">
          <input type="hidden" name="poNumber" value="${escapeHtml(body.poNumber)}">
          <input type="hidden" name="locationId" value="${escapeHtml(postedLocationId)}">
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
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as Record<string, string>;
    try {
      const order = submitCheckout(auth.ctx.db, rt.clock, auth.ctx.tenant.currency, auth.user, {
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
}
