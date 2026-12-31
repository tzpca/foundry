import { AppError } from "./errors.js";

export function requireSafeInteger(
  value: unknown,
  code = "invalid_integer",
  message = "Value must be an integer.",
): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new AppError(400, code, message);
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (!Number.isSafeInteger(parsed)) throw new AppError(400, code, message);
    return parsed;
  }
  throw new AppError(400, code, message);
}

export function requireNonNegativeInteger(value: unknown, code: string, message: string): number {
  const parsed = requireSafeInteger(value, code, message);
  if (parsed < 0) throw new AppError(400, code, message);
  return parsed;
}

export function requirePositiveInteger(value: unknown, code: string, message: string): number {
  const parsed = requireSafeInteger(value, code, message);
  if (parsed <= 0) throw new AppError(400, code, message);
  return parsed;
}
