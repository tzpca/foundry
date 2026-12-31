import type { Clock } from "../clock.js";
import { systemClock } from "../clock.js";
import { migrateTenantDb, openPlatformDb } from "../db/migrate.js";
import { createTenantRecord } from "./registry.js";
import { createUser } from "../modules/auth/service.js";

export async function provisionTenant(
  dataDir: string,
  input: { slug: string; name: string; currency: string; adminEmail: string; adminPassword: string; adminName?: string },
  clock: Clock = systemClock(),
) {
  const platform = openPlatformDb(dataDir, clock);
  try {
    const tenant = createTenantRecord(platform, input, clock);
    const db = migrateTenantDb(dataDir, tenant.id, clock);
    try {
      const admin = await createUser(db, clock, {
        email: input.adminEmail,
        displayName: input.adminName ?? "Distributor admin",
        password: input.adminPassword,
        role: "distributor_admin",
        companyId: null,
        actorUserId: null,
      });
      return { tenant, admin };
    } finally {
      db.close();
    }
  } finally {
    platform.close();
  }
}
