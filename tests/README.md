# Test Catalog

Plain-English inventory of every permanent automated test that runs in GitHub
Actions CI for this repository.

## Permanent automated tests

| Test file | Type | What it verifies (plain English) | Owner |
| --- | --- | --- | --- |
| `tests/unit/ac01-migrate.test.ts` | unit | Migrations create the control-plane and tenant databases, stay idempotent, enforce foreign keys, reject updates to append-only tables, and keep tenant tables free of `tenant_id` columns. | `@Code` |
| `tests/unit/ac02-isolation.test.ts` | unit | Tenant databases are separate files; unknown and suspended slugs return the same 404; damaging one tenant file does not stop the other tenant. | `@Code` |
| `tests/unit/ac03-provision.test.ts` | unit | The provisioning CLI creates a migrated tenant, rejects duplicate or invalid slugs, and seed fails without `FOUNDRY_DEMO_PASSWORD` and stays idempotent. | `@Code` |
| `tests/unit/ac04-auth.test.ts` | unit | Passwords are salted scrypt hashes; login sets an HttpOnly tenant cookie; generic auth failures; cross-tenant sessions fail; logout and expiry work; CSRF is required; the 11th failed login returns 429. | `@Code` |
| `tests/unit/ac05-rbac.test.ts` | unit | API routes deny anonymous callers, enforce the role matrix, keep staff read-only on admin writes, and hide other companies' orders, prices, and customer part numbers from buyers. | `@Code` |
| `tests/unit/ac06-pricing.test.ts` | unit | Price resolution prefers location contracts, then company contracts, then quantity breaks, then list prices; dates, overlaps, missing prices, and half-up line totals behave as specified. | `@Code` |
| `tests/unit/ac07-uom.test.ts` | unit | UOM conversions compute base quantities and reject non-sellable UOMs or quantities that miss min/increment rules. | `@Code` |
| `tests/unit/ac08-lookup.test.ts` | unit | Part-number lookup normalizes punctuation, follows distributor/manufacturer/customer order, hides another company's customer numbers, and reports ambiguous matches. | `@Code` |
| `tests/unit/ac09-search.test.ts` | unit | Catalog search matches keywords and part numbers, combines parametric filters, hides discontinued SKUs from buyers, and caps page size. | `@Code` |
| `tests/unit/ac10-quick-order.test.ts` | unit | Quick-order preview parses typed rows, paste, and CSV, reports row errors, enforces the row limit, and adds only valid rows. | `@Code` |
| `tests/unit/ac11-submit.test.ts` | unit | Checkout requires PO, ship-to, and allowed terms for orders; snapshots prices; rejects unavailable order lines; accepts RFQs; clears the cart; and rejects reused submission tokens. | `@Code` |
| `tests/unit/ac12-lifecycle.test.ts` | unit | Only allowed order/RFQ transitions succeed; quoting stores prices and totals; buyers can accept only their own quoted RFQs; status events are recorded. | `@Code` |
| `tests/unit/ac13-documents.test.ts` | unit | Document upload accepts allowed types, rejects bad or oversized files, stores random keys under the tenant directory, and serves files only to same-tenant sessions with nosniff. | `@Code` |
| `tests/unit/ac14-seed.test.ts` | unit | Seed creates northline and harbor with fictional `@example.com` users, companies, catalog, and a shared SKU whose prices differ by tenant. | `@Code` |
| `tests/unit/ac15-openapi.test.ts` | unit | Registered `/v1` routes match `openapi/openapi.yaml`, `/v1/openapi.json` serves OpenAPI 3.1, and API errors use the standard envelope. | `@Code` |
| `tests/unit/review-cycle1.test.ts` | unit | Rejects fractional money and thousandths, leaves no partial RFQ quote writes, and returns 400 for quick-order row and 1 MiB limit breaches. | `@Code` |

## Manual-only or intentionally not automated

- Landing page appearance: check manually until automated browser tests are added.
- AC-16 through AC-21 `[e2e]` black-box specs are owned by `@Test` and are not committed in this change.
- AC-23 Safari/Firefox and physical-device checks remain manual-only.

## How to run

- Unit tests: `npm test`
- End-to-end tests: `npm run test:e2e` (skips when `tests/e2e` has no specs)
- CI workflow: `.github/workflows/ci.yml`
