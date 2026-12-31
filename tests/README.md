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
| `tests/unit/location-cart-pricing.test.ts` | unit | AC-1–AC-4: Cart and checkout review apply a saved or posted ship-to location so pre-commit prices match the submitted order, including Alpha Job Site contract pricing, location switches, invalid-location rejection, and web cart/checkout/review pages. | `@Code` |
| `tests/unit/catalog-search-sql.test.ts` | unit | AC-1–AC-7: Catalog search indexes apply to fresh and existing tenant databases; SQL search preserves keyword, part-number, visibility, parametric, pagination, and facet behaviour; statement counts stay constant as catalogs grow. | `@Code` |
| `tests/unit/quote-expiry-login-hardening.test.ts` | unit | AC-1–AC-9: Expired quotes cannot be accepted on API or web routes; date and timestamp boundaries, invalid validity, decline, and visibility rules hold; password hashing is asynchronous and compatible; unknown-email login does dummy scrypt; login throttle is per account+IP and per IP without trusting forwarded headers. | `@Code` |
| `tests/unit/quantity-break-overlap.test.ts` | unit | AC-1–AC-7: Active quantity-break price lists reject overlapping SKU, UOM, and tier writes on create, item upsert, and update; disjoint dates or tiers, other kinds, inactive lists, and a second tenant stay accepted; existing list and contract overlap checks still return 409. | `@Code` |
| `tests/e2e/helpers.ts` | e2e helper | Starts a temporary seeded Foundry server when one is not already running, signs demo users in, and shares security-header and accessibility checks. Demo passwords come from `FOUNDRY_DEMO_PASSWORD` at runtime. | `@Test` |
| `tests/e2e/ac16-catalog.spec.ts` | e2e | AC-16: A northline buyer signs in, searches by keyword, applies a parametric diameter filter, opens a SKU, sees attributes, UOM conversions, cross-references, and document links, downloads a document, and sees Contract price, Quantity break, and List price labels change with quantity and UOM. | `@Test` |
| `tests/e2e/ac17-quick-order.spec.ts` | e2e | AC-17: A buyer uses quick order with typed rows, bulk paste, and CSV upload. Invalid rows show their errors and are not added. Valid rows reach the cart. Changing UOM in the cart re-prices the line. | `@Test` |
| `tests/e2e/ac18-ordering.spec.ts` | e2e | AC-18: A buyer submits an order with PO number, ship-to location, and payment terms, sees the confirmation, and finds the order in My orders. The buyer submits an RFQ, staff quotes it, and the buyer accepts the quote. Missing PO, another company's location, and disallowed payment terms are rejected with visible errors. | `@Test` |
| `tests/e2e/ac19-admin.spec.ts` | e2e | AC-19: A distributor admin creates a company, location, and buyer, edits a SKU with UOMs and attributes, confirms the attribute value persists on SKU detail, adds a contract price, uploads a document, and sees submitted orders and RFQs. Staff can view admin resources but cannot edit them. Buyers cannot open admin pages. | `@Test` |
| `tests/e2e/ac20-isolation.spec.ts` | e2e | AC-20: After signing in to northline, requests for harbor pages, API resources, documents, and record IDs, including the shared SKU, never return harbor data. The northline session is not accepted under harbor. Shared SKU prices differ by tenant. | `@Test` |
| `tests/e2e/ac21-a11y-security.spec.ts` | e2e | AC-21: Pages send the required security headers, load no third-party resources, expose labelled keyboard-reachable controls, and show no horizontal page overflow at 390×844 on catalog, SKU detail, quick order, cart, checkout, and admin pages. | `@Test` |
| `tests/e2e/location-cart-pricing.spec.ts` | e2e | AC-5: A northline buyer adds 1 EA of SHARED-100, selects Alpha Job Site on the cart, and sees USD 8.25 contract prices. Checkout preselects that location. Reviewing Alpha Branch shows USD 9.05. Reviewing Alpha Job Site shows USD 8.25 as unit price, line total, and subtotal before the order is placed. The order page and API order then match USD 8.25 for Alpha Job Site. The cart Ship to form stays labelled and fits 390×844. | `@Test` |

## Manual-only or intentionally not automated

- Landing page appearance: check manually until automated browser tests are added.
- AC-23 is manual-only: spot-check buyer and admin flows in Safari and Firefox and on a physical mobile device. Those browsers and devices are not available in CI.

## How to run

- Unit tests: `npm test`
- End-to-end tests: `npm run test:e2e` (Playwright starts against a temporary seeded data directory when the app is not already running)
- CI workflow: `.github/workflows/ci.yml`
