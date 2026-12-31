import { AppError } from "../../errors.js";

export function assertPasswordPolicy(password: string): void {
  if (password.length < 12) {
    throw new AppError(400, "invalid_password", "Password must be at least 12 characters.");
  }
}
