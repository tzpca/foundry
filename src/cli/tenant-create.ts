import { loadConfig, requireNewUserPassword } from "../config.js";
import { provisionTenant } from "../platform/provision.js";
import { parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2));
const slug = args.slug;
const name = args.name;
const currency = args.currency;
if (!slug || !name || !currency) {
  console.error('Usage: npm run tenant:create -- --slug <slug> --name "<name>" --currency <ISO>');
  process.exit(1);
}

const password = requireNewUserPassword();
const email = args.email ?? `admin@${slug}.example.com`;
const config = loadConfig();

try {
  const result = await provisionTenant(config.dataDir, {
    slug,
    name,
    currency: currency.toUpperCase(),
    adminEmail: email,
    adminPassword: password,
  });
  console.log(`Created tenant ${result.tenant.slug} (${result.tenant.id})`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
