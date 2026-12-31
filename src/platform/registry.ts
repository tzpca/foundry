import { isoNow, type Clock } from "../clock.js";
import { isValidSlug } from "../crypto.js";
import { AppError } from "../errors.js";
import { newId } from "../ids.js";
import type { SqliteDb } from "../db/sqlite.js";
import type { TenantRecord } from "./types.js";

export function listTenants(platform: SqliteDb): TenantRecord[] {
  return platform.all<TenantRecord>("SELECT id, slug, name, status, currency, created_at FROM tenants ORDER BY slug");
}

export function getTenantBySlug(platform: SqliteDb, slug: string): TenantRecord | undefined {
  return platform.get<TenantRecord>(
    "SELECT id, slug, name, status, currency, created_at FROM tenants WHERE slug = ?",
    [slug],
  );
}

export function getTenantById(platform: SqliteDb, id: string): TenantRecord | undefined {
  return platform.get<TenantRecord>(
    "SELECT id, slug, name, status, currency, created_at FROM tenants WHERE id = ?",
    [id],
  );
}

export function createTenantRecord(
  platform: SqliteDb,
  input: { slug: string; name: string; currency: string },
  clock: Clock,
): TenantRecord {
  const slug = input.slug.trim();
  if (!isValidSlug(slug)) {
    throw new AppError(400, "invalid_slug", "Tenant slug must match [a-z0-9-]{2,40}.");
  }
  if (!/^[A-Z]{3}$/.test(input.currency)) {
    throw new AppError(400, "invalid_currency", "Currency must be an ISO-4217 code.");
  }
  if (getTenantBySlug(platform, slug)) {
    throw new AppError(409, "duplicate_slug", "A tenant with that slug already exists.");
  }
  const record: TenantRecord = {
    id: newId(),
    slug,
    name: input.name.trim(),
    status: "active",
    currency: input.currency,
    created_at: isoNow(clock),
  };
  platform.run(
    "INSERT INTO tenants (id, slug, name, status, currency, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [record.id, record.slug, record.name, record.status, record.currency, record.created_at],
  );
  platform.run(
    "INSERT INTO platform_audit_events (id, action, target_type, target_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [newId(), "tenant.create", "tenant", record.id, `Created tenant ${record.slug}`, record.created_at],
  );
  return record;
}

export function resolveActiveTenant(platform: SqliteDb, slug: string): TenantRecord | undefined {
  const tenant = getTenantBySlug(platform, slug);
  if (!tenant || tenant.status !== "active") return undefined;
  return tenant;
}
