import { loadConfig, requireNewUserPassword } from "../config.js";
import { migrateAll, openPlatformDb } from "../db/migrate.js";
import { ConnectionRouter } from "../db/router.js";
import { createUser } from "../modules/auth/service.js";
import { getTenantBySlug } from "../platform/registry.js";
import type { Role } from "../platform/types.js";
import { systemClock } from "../clock.js";
import { parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2));
if (!args.tenant || !args.email || !args.role) {
  console.error("Usage: npm run user:create -- --tenant <slug> --email <email> --role distributor_admin");
  process.exit(1);
}

const role = args.role as Role;
if (!["distributor_admin", "distributor_staff", "buyer"].includes(role)) {
  console.error("Invalid role.");
  process.exit(1);
}

const password = requireNewUserPassword();
const config = loadConfig();
migrateAll(config.dataDir);
const platform = openPlatformDb(config.dataDir);
const tenant = getTenantBySlug(platform, args.tenant);
if (!tenant) {
  console.error("Unknown tenant.");
  process.exit(1);
}
const router = new ConnectionRouter(config.dataDir);
const ctx = router.openTenant(tenant);
try {
  const user = await createUser(ctx.db, systemClock(), {
    email: args.email,
    displayName: args.name ?? args.email,
    password,
    role,
    companyId: args.companyId ?? null,
    actorUserId: null,
  });
  console.log(`Created user ${user.email}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
} finally {
  router.closeAll();
  platform.close();
}
