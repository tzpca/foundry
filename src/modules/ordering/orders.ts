import { isoNow, type Clock } from "../../clock.js";
import type { SqliteDb } from "../../db/sqlite.js";
import { AppError } from "../../errors.js";
import { newId, newToken } from "../../ids.js";
import { requireNonNegativeInteger } from "../../integers.js";
import { lineTotalMinor } from "../../qty.js";
import type { Role } from "../../platform/types.js";
import { getCompany, getLocation, listCompanyPaymentTerms } from "../accounts/service.js";
import { getSku } from "../catalog/service.js";
import { validateOrderUom } from "../catalog/uom.js";
import { resolvePrice } from "../pricing/service.js";
import { writeAudit } from "../audit/service.js";
import { getOrCreateCart, viewCart } from "./cart.js";

const ORDER_TRANSITIONS: Record<string, string[]> = {
  submitted: ["acknowledged", "cancelled"],
  acknowledged: ["cancelled"],
};

const RFQ_TRANSITIONS: Record<string, string[]> = {
  submitted: ["quoted", "cancelled"],
  quoted: ["accepted", "declined", "cancelled"],
};

function nextNumber(db: SqliteDb, kind: "order" | "rfq"): string {
  const row = db.get<{ next_value: number }>("SELECT next_value FROM order_sequences WHERE kind = ?", [kind]);
  const value = row?.next_value ?? 1;
  db.run("UPDATE order_sequences SET next_value = ? WHERE kind = ?", [value + 1, kind]);
  const prefix = kind === "order" ? "SO-" : "RFQ-";
  return `${prefix}${String(value).padStart(6, "0")}`;
}

function writeStatus(
  db: SqliteDb,
  clock: Clock,
  orderId: string,
  fromStatus: string | null,
  toStatus: string,
  note: string | null,
  actorUserId: string | null,
) {
  db.run(
    "INSERT INTO order_status_events (id, order_id, from_status, to_status, note, actor_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [newId(), orderId, fromStatus, toStatus, note, actorUserId, isoNow(clock)],
  );
}

export function submitCheckout(
  db: SqliteDb,
  clock: Clock,
  currency: string,
  user: { id: string; company_id: string | null; role: Role },
  input: {
    kind: "order" | "rfq";
    poNumber?: string | null;
    locationId: string;
    paymentTermsCode?: string | null;
    requestedDate?: string | null;
    notes?: string | null;
    submissionToken: string;
  },
) {
  if (user.role !== "buyer" || !user.company_id) throw new AppError(403, "forbidden", "Only buyers can submit.");
  const company = getCompany(db, user.company_id);
  if (!company || company.status !== "active") throw new AppError(403, "company_inactive", "Company is inactive.");
  const cart = getOrCreateCart(db, clock, user.id);
  if (!cart.submission_token || cart.submission_token !== input.submissionToken) {
    throw new AppError(409, "submission_token_reused", "This checkout was already submitted.");
  }
  const location = getLocation(db, input.locationId);
  if (!location || location.company_id !== user.company_id || location.status !== "active") {
    throw new AppError(400, "invalid_location", "Ship to must be an active location of your company.");
  }
  const po = input.poNumber?.trim() ?? "";
  if (input.kind === "order") {
    if (!po) throw new AppError(400, "po_required", "PO number is required for orders.");
    if (po.length > 50) throw new AppError(400, "po_too_long", "PO number must be 50 characters or fewer.");
    if (!input.paymentTermsCode) throw new AppError(400, "terms_required", "Payment terms are required for orders.");
    const allowed = listCompanyPaymentTerms(db, user.company_id).map((row) => String(row.code));
    if (!allowed.includes(input.paymentTermsCode)) {
      throw new AppError(400, "terms_not_allowed", "Payment terms are not allowed for this company.");
    }
  } else if (po.length > 50) {
    throw new AppError(400, "po_too_long", "PO number must be 50 characters or fewer.");
  }
  if (input.notes && input.notes.length > 1000) throw new AppError(400, "notes_too_long", "Notes must be 1000 characters or fewer.");

  return db.transaction(() => {
    const fresh = getOrCreateCart(db, clock, user.id);
    if (fresh.submission_token !== input.submissionToken) {
      throw new AppError(409, "submission_token_reused", "This checkout was already submitted.");
    }
    db.run("UPDATE carts SET location_id = ? WHERE id = ?", [input.locationId, fresh.id]);
    const view = viewCart(db, clock, currency, user, clock.today());
    if (view.lines.length === 0) throw new AppError(400, "empty_cart", "Cart is empty.");
    const lineErrors: { lineId: string; code: string }[] = [];
    const snapshots: {
      skuId: string;
      sku: string;
      name: string;
      uom: string;
      qtyMilli: number;
      baseQtyMilli: number;
      unitPriceMinor: number | null;
      priceSource: string | null;
      priceListId: string | null;
      lineTotalMinor: number | null;
    }[] = [];
    for (const line of view.lines) {
      const sku = getSku(db, line.skuId);
      if (!sku || sku.status !== "active") {
        lineErrors.push({ lineId: line.id, code: "discontinued" });
        continue;
      }
      try {
        const checked = validateOrderUom(db, line.skuId, line.uomCode, line.qtyMilli);
        const price = resolvePrice(db, currency, {
          companyId: user.company_id!,
          locationId: input.locationId,
          skuId: line.skuId,
          uomCode: line.uomCode,
          qtyMilli: line.qtyMilli,
          date: clock.today(),
        });
        if (price.source === "price_unavailable") {
          if (input.kind === "order") {
            lineErrors.push({ lineId: line.id, code: "price_unavailable" });
            continue;
          }
          snapshots.push({
            skuId: line.skuId,
            sku: String(sku.sku),
            name: String(sku.name),
            uom: line.uomCode,
            qtyMilli: line.qtyMilli,
            baseQtyMilli: checked.baseQtyMilli,
            unitPriceMinor: null,
            priceSource: null,
            priceListId: null,
            lineTotalMinor: null,
          });
          continue;
        }
        snapshots.push({
          skuId: line.skuId,
          sku: String(sku.sku),
          name: String(sku.name),
          uom: line.uomCode,
          qtyMilli: line.qtyMilli,
          baseQtyMilli: checked.baseQtyMilli,
          unitPriceMinor: price.unitPriceMinor,
          priceSource: price.source,
          priceListId: price.priceListId,
          lineTotalMinor: lineTotalMinor(price.unitPriceMinor, line.qtyMilli),
        });
      } catch (error) {
        const code = error instanceof AppError ? error.code : "invalid_line";
        lineErrors.push({ lineId: line.id, code });
      }
    }
    if (lineErrors.length > 0) {
      throw new AppError(409, "invalid_lines", "One or more cart lines are invalid.", lineErrors);
    }
    const subtotal = snapshots.reduce((sum, line) => sum + (line.lineTotalMinor ?? 0), 0);
    const orderId = newId();
    const number = nextNumber(db, input.kind);
    const now = isoNow(clock);
    db.run(
      `INSERT INTO orders (id, number, kind, company_id, location_id, buyer_user_id, po_number, payment_terms_code, requested_date, notes, status, currency, subtotal_minor, quoted_total_minor, quote_valid_until, quote_note, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?, NULL, NULL, NULL, ?, ?, 1)`,
      [
        orderId,
        number,
        input.kind,
        user.company_id,
        input.locationId,
        user.id,
        po || null,
        input.paymentTermsCode ?? null,
        input.requestedDate ?? null,
        input.notes ?? null,
        currency,
        subtotal,
        now,
        now,
      ],
    );
    snapshots.forEach((line, index) => {
      db.run(
        `INSERT INTO order_lines (id, order_id, line_number, sku_id, sku_snapshot, name_snapshot, uom_code, qty_milli, base_qty_milli, unit_price_minor, price_source, price_list_id, line_total_minor, quoted_unit_price_minor)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          newId(),
          orderId,
          index + 1,
          line.skuId,
          line.sku,
          line.name,
          line.uom,
          line.qtyMilli,
          line.baseQtyMilli,
          line.unitPriceMinor,
          line.priceSource,
          line.priceListId,
          line.lineTotalMinor,
        ],
      );
    });
    writeStatus(db, clock, orderId, null, "submitted", null, user.id);
    db.run("DELETE FROM cart_lines WHERE cart_id = ?", [fresh.id]);
    db.run("UPDATE carts SET submission_token = ?, location_id = NULL, updated_at = ? WHERE id = ?", [
      newToken(),
      now,
      fresh.id,
    ]);
    writeAudit(db, clock, {
      actorUserId: user.id,
      action: input.kind === "order" ? "order.submit" : "rfq.submit",
      targetType: "order",
      targetId: orderId,
      summary: `Submitted ${number}`,
    });
    return getOrder(db, orderId);
  });
}

export function getOrder(db: SqliteDb, id: string) {
  const order = db.get("SELECT * FROM orders WHERE id = ?", [id]);
  if (!order) return undefined;
  const lines = db.all("SELECT * FROM order_lines WHERE order_id = ? ORDER BY line_number", [id]);
  const events = db.all("SELECT * FROM order_status_events WHERE order_id = ? ORDER BY created_at", [id]);
  return { ...order, lines, events } as typeof order & {
    id: string;
    number: string;
    kind: string;
    company_id: string;
    location_id: string;
    status: string;
    currency: string;
    po_number: string | null;
    quoted_total_minor: number | null;
    lines: typeof lines;
    events: typeof events;
  };
}

export function listOrders(
  db: SqliteDb,
  viewer: { role: Role; companyId: string | null },
  filters: { kind?: string; status?: string; companyId?: string; limit: number; offset: number },
) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (viewer.role === "buyer") {
    where.push("company_id = ?");
    params.push(viewer.companyId ?? "");
  } else if (filters.companyId) {
    where.push("company_id = ?");
    params.push(filters.companyId);
  }
  if (filters.kind) {
    where.push("kind = ?");
    params.push(filters.kind);
  }
  if (filters.status) {
    where.push("status = ?");
    params.push(filters.status);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = Number(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM orders ${clause}`, params)?.n ?? 0);
  const items = db.all(`SELECT * FROM orders ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [
    ...params,
    filters.limit,
    filters.offset,
  ]);
  return { items, total, limit: filters.limit, offset: filters.offset };
}

export function assertOrderVisible(
  db: SqliteDb,
  orderId: string,
  viewer: { role: Role; companyId: string | null },
) {
  const order = getOrder(db, orderId);
  if (!order) throw new AppError(404, "not_found", "Order not found.");
  if (viewer.role === "buyer" && order.company_id !== viewer.companyId) {
    throw new AppError(404, "not_found", "Order not found.");
  }
  return order;
}

export function changeOrderStatus(
  db: SqliteDb,
  clock: Clock,
  orderId: string,
  toStatus: string,
  note: string | null,
  actorUserId: string,
) {
  const order = getOrder(db, orderId);
  if (!order) throw new AppError(404, "not_found", "Order not found.");
  const map = order.kind === "order" ? ORDER_TRANSITIONS : RFQ_TRANSITIONS;
  const allowed = map[String(order.status)] ?? [];
  if (!allowed.includes(toStatus)) {
    throw new AppError(409, "invalid_transition", "That status change is not allowed.");
  }
  if (order.kind === "rfq" && toStatus === "quoted") {
    throw new AppError(409, "invalid_transition", "Use the quote endpoint to quote an RFQ.");
  }
  db.run("UPDATE orders SET status = ?, updated_at = ?, version = version + 1 WHERE id = ?", [
    toStatus,
    isoNow(clock),
    orderId,
  ]);
  writeStatus(db, clock, orderId, String(order.status), toStatus, note, actorUserId);
  writeAudit(db, clock, {
    actorUserId,
    action: "order.status",
    targetType: "order",
    targetId: orderId,
    summary: `Status ${order.status} -> ${toStatus}`,
  });
  return getOrder(db, orderId);
}

export function quoteRfq(
  db: SqliteDb,
  clock: Clock,
  orderId: string,
  input: {
    lines: { lineId: string; quotedUnitPriceMinor: number }[];
    quoteValidUntil?: string | null;
    quoteNote?: string | null;
  },
  actorUserId: string,
) {
  const order = getOrder(db, orderId);
  if (!order) throw new AppError(404, "not_found", "Order not found.");
  if (order.kind !== "rfq" || order.status !== "submitted") {
    throw new AppError(409, "invalid_transition", "Only submitted RFQs can be quoted.");
  }
  const prepared: { lineId: string; quotedUnitPriceMinor: number; qtyMilli: number }[] = [];
  for (const line of order.lines as { id: string; qty_milli: number }[]) {
    const quoted = input.lines.find((item) => item.lineId === line.id);
    if (!quoted) throw new AppError(400, "missing_quote_line", "Every RFQ line needs a quoted price.");
    const quotedUnitPriceMinor = requireNonNegativeInteger(
      quoted.quotedUnitPriceMinor,
      "invalid_price",
      "Quoted price must be a non-negative integer in minor units.",
    );
    prepared.push({ lineId: line.id, quotedUnitPriceMinor, qtyMilli: line.qty_milli });
  }
  return db.transaction(() => {
    let total = 0;
    for (const line of prepared) {
      db.run("UPDATE order_lines SET quoted_unit_price_minor = ? WHERE id = ?", [line.quotedUnitPriceMinor, line.lineId]);
      total += lineTotalMinor(line.quotedUnitPriceMinor, line.qtyMilli);
    }
    db.run(
      "UPDATE orders SET status = 'quoted', quoted_total_minor = ?, quote_valid_until = ?, quote_note = ?, updated_at = ?, version = version + 1 WHERE id = ?",
      [total, input.quoteValidUntil ?? null, input.quoteNote ?? null, isoNow(clock), orderId],
    );
    writeStatus(db, clock, orderId, "submitted", "quoted", input.quoteNote ?? null, actorUserId);
    writeAudit(db, clock, {
      actorUserId,
      action: "rfq.quote",
      targetType: "order",
      targetId: orderId,
      summary: "Quoted RFQ",
    });
    return getOrder(db, orderId);
  });
}

export function respondToQuote(
  db: SqliteDb,
  clock: Clock,
  orderId: string,
  decision: "accept" | "decline",
  user: { id: string; company_id: string | null; role: Role },
) {
  const order = assertOrderVisible(db, orderId, { role: user.role, companyId: user.company_id });
  if (order.kind !== "rfq" || order.status !== "quoted") {
    throw new AppError(409, "invalid_transition", "Only quoted RFQs can be accepted or declined.");
  }
  const toStatus = decision === "accept" ? "accepted" : "declined";
  db.run("UPDATE orders SET status = ?, updated_at = ?, version = version + 1 WHERE id = ?", [
    toStatus,
    isoNow(clock),
    orderId,
  ]);
  writeStatus(db, clock, orderId, "quoted", toStatus, null, user.id);
  return getOrder(db, orderId);
}
