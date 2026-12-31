import type { FastifyInstance } from "fastify";
import { getLocation } from "../modules/accounts/service.js";
import { viewerOf } from "../http/viewer.js";
import { formatMoney, priceSourceLabel } from "../money.js";
import { assertOrderVisible, changeOrderStatus, listOrders, respondToQuote } from "../modules/ordering/orders.js";
import { formatMilli } from "../qty.js";
import { escapeHtml, layout } from "./html.js";
import type { PageRuntime } from "./page-runtime.js";

export function registerOrderPages(app: FastifyInstance, rt: PageRuntime) {
  function ordersPage(kind: "order" | "rfq", title: string) {
    app.get(`/t/:slug/${kind === "order" ? "orders" : "quotes"}`, async (request, reply) => {
      const { slug } = request.params as { slug: string };
      const auth = rt.requirePage(request, reply, slug);
      if (!auth) return;
      const list = listOrders(auth.ctx.db, viewerOf(auth.user), { kind, limit: 50, offset: 0 });
      return rt.send(reply, layout({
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
    const auth = rt.requirePage(request, reply, slug);
    if (!auth) return;
    try {
      const order = assertOrderVisible(auth.ctx.db, orderId, viewerOf(auth.user));
      const shipTo = getLocation(auth.ctx.db, String(order.location_id ?? ""));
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
      return rt.send(reply, layout({
        title: String(order.number),
        slug,
        tenantName: auth.ctx.tenant.name,
        user: { displayName: auth.user.display_name, role: auth.user.role },
        csrf: auth.csrf,
        body: `<h1>${escapeHtml(order.number)}</h1>
          <p>Status: ${escapeHtml(order.status)}</p>
          <p>PO number: ${escapeHtml(order.po_number)}</p>
          <p>Ship to: ${escapeHtml(shipTo?.name ?? order.location_id)}</p>
          ${order.quoted_total_minor !== null && order.quoted_total_minor !== undefined ? `<p>Quoted total: ${escapeHtml(formatMoney(Number(order.quoted_total_minor), String(order.currency)))}</p>` : ""}
          <div class="table-wrap"><table><thead><tr><th>SKU</th><th>Qty</th><th>Source</th><th>Total</th><th>Quoted unit price</th></tr></thead>
          <tbody>${(order.lines as Record<string, unknown>[]).map((line) => `<tr><td>${escapeHtml(line.sku_snapshot)}</td><td>${escapeHtml(formatMilli(Number(line.qty_milli)))} ${escapeHtml(line.uom_code)}</td><td>${escapeHtml(priceSourceLabel(String(line.price_source ?? "")))}</td><td>${line.line_total_minor !== null ? escapeHtml(formatMoney(Number(line.line_total_minor), String(order.currency))) : "Price on request"}</td><td>${line.quoted_unit_price_minor !== null && line.quoted_unit_price_minor !== undefined ? escapeHtml(formatMoney(Number(line.quoted_unit_price_minor), String(order.currency))) : ""}</td></tr>`).join("")}</tbody></table></div>
          ${actions}`,
      }));
    } catch {
      return rt.notFoundTenant(request, reply);
    }
  });

  app.post("/t/:slug/orders/:orderId/status", async (request, reply) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { status?: string; note?: string };
    changeOrderStatus(auth.ctx.db, rt.clock, orderId, body.status ?? "", body.note ?? null, auth.user.id);
    return reply.redirect(`/t/${slug}/orders/${orderId}`);
  });

  app.post("/t/:slug/orders/:orderId/quote-response", async (request, reply) => {
    const { slug, orderId } = request.params as { slug: string; orderId: string };
    const auth = rt.requirePage(request, reply, slug, ["buyer"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { decision?: "accept" | "decline" };
    respondToQuote(auth.ctx.db, rt.clock, orderId, body.decision === "decline" ? "decline" : "accept", auth.user);
    return reply.redirect(`/t/${slug}/orders/${orderId}`);
  });
}
