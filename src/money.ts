export function formatMoney(minor: number, currency: string): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const major = Math.trunc(abs / 100);
  const cents = (abs % 100).toString().padStart(2, "0");
  return `${sign}${currency} ${major}.${cents}`;
}

export function priceSourceLabel(source: string | null | undefined): string {
  if (source === "contract") return "Contract price";
  if (source === "quantity_break") return "Quantity break";
  if (source === "list") return "List price";
  return "Price on request";
}
