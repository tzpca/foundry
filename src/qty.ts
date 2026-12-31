import { AppError } from "./errors.js";

export function parseQtyInput(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) return null;
    const milli = raw * 1000;
    return Number.isSafeInteger(milli) ? milli : null;
  }
  if (typeof raw === "string") return parseQtyToMilli(raw);
  return null;
}

export function parseQtyToMilli(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+(\.\d{1,3})?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  const milli = Number.parseInt(whole ?? "0", 10) * 1000 + Number.parseInt((frac + "000").slice(0, 3), 10);
  if (!Number.isSafeInteger(milli) || milli <= 0) return null;
  return milli;
}

export function formatMilli(milli: number): string {
  const sign = milli < 0 ? "-" : "";
  const abs = Math.abs(milli);
  const whole = Math.trunc(abs / 1000);
  const frac = abs % 1000;
  if (frac === 0) return `${sign}${whole}`;
  return `${sign}${whole}.${frac.toString().padStart(3, "0").replace(/0+$/, "")}`;
}

export function baseQtyMilli(qtyMilli: number, factorToBaseMilli: number): number {
  return Math.trunc((qtyMilli * factorToBaseMilli) / 1000);
}

export function lineTotalMinor(unitPriceMinor: number, qtyMilli: number): number {
  return Math.trunc((unitPriceMinor * qtyMilli + 500) / 1000);
}

export function assertQtyRules(
  qtyMilli: number,
  minQtyMilli: number,
  incrementMilli: number,
): void {
  if (qtyMilli < minQtyMilli || incrementMilli <= 0 || qtyMilli % incrementMilli !== 0) {
    throw new AppError(400, "quantity_rule", "Quantity does not meet the minimum or increment for this UOM.");
  }
}
