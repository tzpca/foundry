import { isoNow, type Clock } from "../../clock.js";
import { hashPassword, normalizeEmail, sha256Hex, verifyDummyPassword, verifyPassword } from "../../crypto.js";
import type { SqliteDb } from "../../db/sqlite.js";
import { AppError, GENERIC_AUTH_FAILURE } from "../../errors.js";
import { newId, newToken } from "../../ids.js";
import type { Role, SessionRecord, UserRecord } from "../../platform/types.js";
import { writeAudit } from "../audit/service.js";
import { assertPasswordPolicy } from "./passwords.js";
import { normalizeClientIp, type LoginThrottle } from "./throttle.js";

const SESSION_MS = 12 * 60 * 60 * 1000;

export type PublicUser = {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  companyId: string | null;
  status: "active" | "disabled";
};

function toPublic(user: UserRecord): PublicUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
    role: user.role,
    companyId: user.company_id,
    status: user.status,
  };
}

export function getUserById(db: SqliteDb, id: string): UserRecord | undefined {
  return db.get<UserRecord>(
    "SELECT id, email, display_name, password_hash, password_salt, role, company_id, status FROM users WHERE id = ?",
    [id],
  );
}

export function getUserByEmail(db: SqliteDb, email: string): UserRecord | undefined {
  return db.get<UserRecord>(
    "SELECT id, email, display_name, password_hash, password_salt, role, company_id, status FROM users WHERE email = ?",
    [normalizeEmail(email)],
  );
}

function companyActive(db: SqliteDb, companyId: string | null): boolean {
  if (!companyId) return true;
  const row = db.get<{ status: string }>("SELECT status FROM companies WHERE id = ?", [companyId]);
  return row?.status === "active";
}

export async function createUser(
  db: SqliteDb,
  clock: Clock,
  input: {
    email: string;
    displayName: string;
    password: string;
    role: Role;
    companyId: string | null;
    actorUserId: string | null;
  },
): Promise<PublicUser> {
  assertPasswordPolicy(input.password);
  const email = normalizeEmail(input.email);
  if (!email.includes("@")) throw new AppError(400, "invalid_email", "Email is invalid.");
  if (input.role === "buyer" && !input.companyId) {
    throw new AppError(400, "company_required", "Buyers must belong to a company.");
  }
  if (input.role !== "buyer" && input.companyId) {
    throw new AppError(400, "company_not_allowed", "Staff and admin users cannot belong to a company.");
  }
  if (getUserByEmail(db, email)) throw new AppError(409, "duplicate_email", "A user with that email already exists.");
  const { hash, salt } = await hashPassword(input.password);
  const id = newId();
  const now = isoNow(clock);
  db.run(
    `INSERT INTO users (id, email, display_name, password_hash, password_salt, role, company_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    [id, email, input.displayName.trim(), hash, salt, input.role, input.companyId, now, now],
  );
  writeAudit(db, clock, {
    actorUserId: input.actorUserId,
    action: "user.create",
    targetType: "user",
    targetId: id,
    summary: `Created user ${email} with role ${input.role}`,
  });
  return toPublic(getUserById(db, id)!);
}

export async function login(
  db: SqliteDb,
  clock: Clock,
  throttle: LoginThrottle,
  tenantSlug: string,
  emailRaw: string,
  password: string,
  clientIp: string,
): Promise<{ token: string; csrfToken: string; user: PublicUser }> {
  const email = normalizeEmail(emailRaw);
  const ip = normalizeClientIp(clientIp);
  if (throttle.tooMany(tenantSlug, email, ip, clock.now().getTime())) {
    throw new AppError(429, "too_many_attempts", "Too many sign-in attempts. Try again later.");
  }
  throttle.reserve(tenantSlug, email, ip);
  try {
    const fail = (): never => {
      throttle.recordFailure(tenantSlug, email, ip, clock.now().getTime());
      throw new AppError(401, "invalid_credentials", GENERIC_AUTH_FAILURE);
    };
    const user = getUserByEmail(db, email);
    if (!user) {
      await verifyDummyPassword(password);
      fail();
    } else {
      const ok = await verifyPassword(password, user.password_hash, user.password_salt);
      if (!ok) fail();
      const fresh = getUserById(db, user.id);
      if (
        !fresh
        || fresh.password_hash !== user.password_hash
        || fresh.password_salt !== user.password_salt
        || fresh.status !== "active"
        || (fresh.role === "buyer" && !companyActive(db, fresh.company_id))
      ) {
        fail();
      } else {
        throttle.clearAccount(tenantSlug, email, ip);
        const now = clock.now();
        const token = newToken();
        const csrfToken = newToken();
        const created = isoNow(clock);
        const expires = new Date(now.getTime() + SESSION_MS).toISOString();
        db.run(
          "INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
          [sha256Hex(token), fresh.id, csrfToken, created, expires],
        );
        return { token, csrfToken, user: toPublic(fresh) };
      }
    }
    throw new AppError(401, "invalid_credentials", GENERIC_AUTH_FAILURE);
  } finally {
    throttle.release(tenantSlug, email, ip);
  }
}

export function loadSession(db: SqliteDb, clock: Clock, token: string | undefined): { session: SessionRecord; user: UserRecord } | null {
  if (!token) return null;
  const session = db.get<SessionRecord>(
    "SELECT token_hash, user_id, csrf_token, created_at, expires_at FROM sessions WHERE token_hash = ?",
    [sha256Hex(token)],
  );
  if (!session) return null;
  if (session.expires_at <= isoNow(clock)) {
    db.run("DELETE FROM sessions WHERE token_hash = ?", [session.token_hash]);
    return null;
  }
  const user = getUserById(db, session.user_id);
  if (!user || user.status !== "active") return null;
  if (user.role === "buyer" && !companyActive(db, user.company_id)) return null;
  return { session, user };
}

export function logout(db: SqliteDb, token: string | undefined): void {
  if (!token) return;
  db.run("DELETE FROM sessions WHERE token_hash = ?", [sha256Hex(token)]);
}

export function publicUser(user: UserRecord): PublicUser {
  return toPublic(user);
}

export async function setUserPassword(
  db: SqliteDb,
  clock: Clock,
  userId: string,
  password: string,
  actorUserId: string | null,
): Promise<void> {
  assertPasswordPolicy(password);
  const { hash, salt } = await hashPassword(password);
  db.run("UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?", [
    hash,
    salt,
    isoNow(clock),
    userId,
  ]);
  db.run("DELETE FROM sessions WHERE user_id = ?", [userId]);
  writeAudit(db, clock, {
    actorUserId,
    action: "user.reset_password",
    targetType: "user",
    targetId: userId,
    summary: "Reset user password",
  });
}

export function setUserStatus(
  db: SqliteDb,
  clock: Clock,
  userId: string,
  status: "active" | "disabled",
  actorUserId: string | null,
): void {
  db.run("UPDATE users SET status = ?, updated_at = ? WHERE id = ?", [status, isoNow(clock), userId]);
  if (status === "disabled") db.run("DELETE FROM sessions WHERE user_id = ?", [userId]);
  writeAudit(db, clock, {
    actorUserId,
    action: status === "disabled" ? "user.disable" : "user.enable",
    targetType: "user",
    targetId: userId,
    summary: `Set user status to ${status}`,
  });
}

export function listUsers(db: SqliteDb, limit: number, offset: number) {
  const total = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users")?.n ?? 0);
  const items = db.all(
    "SELECT id, email, display_name, role, company_id, status, created_at, updated_at FROM users ORDER BY email LIMIT ? OFFSET ?",
    [limit, offset],
  );
  return { items, total, limit, offset };
}
