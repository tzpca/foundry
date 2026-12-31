import { isoNow, type Clock } from "../../clock.js";
import type { SqliteDb } from "../../db/sqlite.js";
import { AppError } from "../../errors.js";
import { newId, newToken } from "../../ids.js";
import { requirePositiveInteger } from "../../integers.js";
import { lineTotalMinor } from "../../qty.js";
import { getLocation } from "../accounts/service.js";
import { getSku } from "../catalog/service.js";
import { listSkuUoms, validateOrderUom } from "../catalog/uom.js";
import { resolvePrice } from "../pricing/service.js";

const INVALID_LOCATION_MESSAGE = "Ship to must be an active location of your company.";

export function isValidCartLocation(
  db: SqliteDb,
  user: { company_id: string | null },
  locationId: unknown,
): locationId is string {
  if (typeof locationId !== "string" || locationId.length === 0 || !user.company_id) return false;
  const location = getLocation(db, locationId);
  return Boolean(location && location.company_id === user.company_id && location.status === "active");
}

export function setCartLocation(
  db: SqliteDb,
  clock: Clock,
  user: { id: string; company_id: string | null },
  locationId: unknown,
) {
  if (!isValidCartLocation(db, user, locationId)) {
    throw new AppError(400, "invalid_location", INVALID_LOCATION_MESSAGE);
  }
  const cart = getOrCreateCart(db, clock, user.id);
  db.run("UPDATE carts SET location_id = ?, updated_at = ? WHERE id = ?", [locationId, isoNow(clock), cart.id]);
  return cart.id;
}

function storedCartLocationId(
  db: SqliteDb,
  user: { company_id: string | null },
  stored: string | null,
): string | null {
  return stored && isValidCartLocation(db, user, stored) ? stored : null;
}

export function getOrCreateCart(db: SqliteDb, clock: Clock, userId: string) {
  let cart = db.get<{ id: string; user_id: string; location_id: string | null; submission_token: string | null }>(
    "SELECT id, user_id, location_id, submission_token FROM carts WHERE user_id = ?",
    [userId],
  );
  if (!cart) {
    const id = newId();
    db.run("INSERT INTO carts (id, user_id, location_id, submission_token, updated_at) VALUES (?, ?, NULL, ?, ?)", [
      id,
      userId,
      newToken(),
      isoNow(clock),
    ]);
    cart = db.get("SELECT id, user_id, location_id, submission_token FROM carts WHERE user_id = ?", [userId])!;
  }
  if (!cart.submission_token) {
    const token = newToken();
    db.run("UPDATE carts SET submission_token = ?, updated_at = ? WHERE id = ?", [token, isoNow(clock), cart.id]);
    cart.submission_token = token;
  }
  return cart;
}

export function addCartLine(
  db: SqliteDb,
  clock: Clock,
  userId: string,
  input: { skuId: string; uomCode: string; qtyMilli: number },
) {
  const sku = getSku(db, input.skuId);
  if (!sku || sku.status !== "active") throw new AppError(400, "discontinued", "SKU is not available.");
  const qtyMilli = requirePositiveInteger(input.qtyMilli, "invalid_quantity", "Quantity must be a positive integer in thousandths.");
  validateOrderUom(db, input.skuId, input.uomCode, qtyMilli);
  const cart = getOrCreateCart(db, clock, userId);
  const existing = db.get<{ id: string; qty_milli: number }>(
    "SELECT id, qty_milli FROM cart_lines WHERE cart_id = ? AND sku_id = ? AND uom_code = ?",
    [cart.id, input.skuId, input.uomCode],
  );
  if (existing) {
    const nextQty = existing.qty_milli + qtyMilli;
    validateOrderUom(db, input.skuId, input.uomCode, nextQty);
    db.run("UPDATE cart_lines SET qty_milli = ? WHERE id = ?", [nextQty, existing.id]);
  } else {
    db.run("INSERT INTO cart_lines (id, cart_id, sku_id, uom_code, qty_milli, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
      newId(),
      cart.id,
      input.skuId,
      input.uomCode,
      qtyMilli,
      isoNow(clock),
    ]);
  }
  db.run("UPDATE carts SET updated_at = ? WHERE id = ?", [isoNow(clock), cart.id]);
  return cart.id;
}

export function updateCartLine(
  db: SqliteDb,
  clock: Clock,
  userId: string,
  lineId: string,
  input: { uomCode?: string; qtyMilli?: number },
) {
  const cart = getOrCreateCart(db, clock, userId);
  const line = db.get<{ id: string; cart_id: string; sku_id: string; uom_code: string; qty_milli: number }>(
    "SELECT id, cart_id, sku_id, uom_code, qty_milli FROM cart_lines WHERE id = ?",
    [lineId],
  );
  if (!line || line.cart_id !== cart.id) throw new AppError(404, "not_found", "Cart line not found.");
  const uomCode = input.uomCode ?? line.uom_code;
  const qtyMilli = requirePositiveInteger(input.qtyMilli ?? line.qty_milli, "invalid_quantity", "Quantity must be a positive integer in thousandths.");
  validateOrderUom(db, line.sku_id, uomCode, qtyMilli);
  db.run("UPDATE cart_lines SET uom_code = ?, qty_milli = ? WHERE id = ?", [uomCode, qtyMilli, lineId]);
  db.run("UPDATE carts SET updated_at = ? WHERE id = ?", [isoNow(clock), cart.id]);
}

export function deleteCartLine(db: SqliteDb, clock: Clock, userId: string, lineId: string) {
  const cart = getOrCreateCart(db, clock, userId);
  const line = db.get<{ cart_id: string }>("SELECT cart_id FROM cart_lines WHERE id = ?", [lineId]);
  if (!line || line.cart_id !== cart.id) throw new AppError(404, "not_found", "Cart line not found.");
  db.run("DELETE FROM cart_lines WHERE id = ?", [lineId]);
  db.run("UPDATE carts SET updated_at = ? WHERE id = ?", [isoNow(clock), cart.id]);
}

export function clearCart(db: SqliteDb, clock: Clock, userId: string) {
  const cart = getOrCreateCart(db, clock, userId);
  db.run("DELETE FROM cart_lines WHERE cart_id = ?", [cart.id]);
  db.run("UPDATE carts SET submission_token = ?, updated_at = ? WHERE id = ?", [newToken(), isoNow(clock), cart.id]);
}

export function viewCart(
  db: SqliteDb,
  clock: Clock,
  currency: string,
  user: { id: string; company_id: string | null },
  date: string,
  options?: { locationId: string | null },
) {
  const cart = getOrCreateCart(db, clock, user.id);
  const locationId = options ? options.locationId : storedCartLocationId(db, user, cart.location_id);
  const lines = db.all<{
    id: string;
    sku_id: string;
    uom_code: string;
    qty_milli: number;
  }>("SELECT id, sku_id, uom_code, qty_milli FROM cart_lines WHERE cart_id = ? ORDER BY created_at", [cart.id]);
  const rendered = lines.map((line) => {
    const sku = getSku(db, line.sku_id)!;
    const uoms = listSkuUoms(db, line.sku_id).filter((uom) => uom.sellable);
    const uom = uoms.find((item) => item.uom_code === line.uom_code);
    const resolution = user.company_id
      ? resolvePrice(db, currency, {
          companyId: user.company_id,
          locationId,
          skuId: line.sku_id,
          uomCode: line.uom_code,
          qtyMilli: line.qty_milli,
          date,
        })
      : { source: "price_unavailable" as const };
    const priced = resolution.source !== "price_unavailable";
    return {
      id: line.id,
      skuId: line.sku_id,
      sku: sku.sku,
      name: sku.name,
      status: sku.status,
      discontinued: sku.status !== "active",
      uomCode: line.uom_code,
      qtyMilli: line.qty_milli,
      sellableUoms: uoms,
      unitPriceMinor: priced ? resolution.unitPriceMinor : null,
      priceSource: priced ? resolution.source : "price_unavailable",
      priceListId: priced ? resolution.priceListId : null,
      lineTotalMinor: priced ? lineTotalMinor(resolution.unitPriceMinor, line.qty_milli) : null,
      baseQtyMilli: uom ? Math.trunc((line.qty_milli * uom.factor_to_base_milli) / 1000) : null,
      baseUomCode: sku.base_uom_code,
    };
  });
  const subtotal = rendered.reduce((sum, line) => sum + (line.lineTotalMinor ?? 0), 0);
  return {
    id: cart.id,
    locationId,
    submissionToken: cart.submission_token,
    lines: rendered,
    subtotalMinor: subtotal,
    currency,
  };
}
