# Spec: Foundry Milestone 1 — Silo-Ready Multi-Tenant B2B Core, Industrial Catalog, Contract Pricing, and PO/RFQ Ordering

- **Repository:** `tzpca/foundry`, base `main` = `380c7bcfb21e63edbd362181fd5228b4ef14854c`
- **Suggested branch:** `feat/m1-b2b-core`
- **Requested by:** Project Foundry (`project-foundry`)
- **Intake Issue:** https://github.com/tzpca/foundry/issues/1
- **Status:** Frozen — ready for Code
- **Decisions:** `DESIGN.md` D-001 and new **D-002..D-008**

## 1. Goal & Non-Goals

### Goal

Deliver the first working version of Project Foundry: a silo-ready, multi-tenant B2B ordering platform for regional industrial, MRO, and building-materials distributors. After Milestone 1:

1. A platform operator can provision distributor **tenants**. Each tenant's data lives in its own database, so isolation is mechanical and a tenant can later move to a dedicated deployment by copying its database.
2. Distributor staff and customer **buyers** sign in to their tenant's portal. Buyers belong to a **Company**, which has **Branches / Job Sites**.
3. Buyers search a parametric industrial catalog by keyword, attribute filters, and distributor, manufacturer, or customer part numbers; view SKU details, UOMs, and technical documents; and see their company's resolved price (`customer contract price → quantity/pack break → list price`).
4. Buyers build a cart from the catalog or a **quick-order grid** (typed rows, bulk paste, CSV upload), choose a UOM per line, and submit an **order** (with PO number, ship-to location, and payment terms) or an **RFQ** (quote request).
5. Distributor admins manage companies, locations, buyers, SKUs, UOMs, attributes, cross-references, documents, pricing, and view and update submitted orders and RFQs.
6. A fictional seed dataset with two isolated demo distributors makes the platform demoable and testable with no real data.
7. Permanent CI tests prove cross-tenant isolation, pricing resolution, UOM and part-number lookup, and end-to-end PO/RFQ submission, and CI privacy checks stay green.

### Non-Goals (Out of Scope for Milestone 1)

- AI Inbox-to-Order, PDF/Excel PO parsing, supplier catalog normalization.
- ERP connectors (QuickBooks Enterprise, NetSuite, Sage, Business Central, Prophet 21, Eclipse).
- Buyer spend limits, approval chains, blanket PO partial releases, LTL freight rating, tax calculation or tax-exemption certificates, credit ledgers, online payments or card capture.
- Inventory/availability tracking, shipping, fulfillment, invoicing, outbound email/SMS.
- Self-service tenant signup, password reset by email, SSO/MFA, public (anonymous) catalog browsing.
- Editing the GitHub Pages landing page (`index.html`) or hosting the application or tenant data on GitHub Pages.
- Production deployment. Running the app locally and in CI is the Milestone 1 target.

## 2. Behavior, Copy & Assets

### 2.1 Stack and layout (D-002)

- Node.js 22, TypeScript (strict), Fastify 5, Zod validation, `@fastify/cookie`, `@fastify/multipart`, `@fastify/static`. Server-rendered HTML with small progressive-enhancement JavaScript; no SPA framework, no CSS framework, no external fonts, CDNs, analytics, or trackers. System font stack.
- Persistence: built-in `node:sqlite` (no native addons), WAL mode, `PRAGMA foreign_keys = ON` on every connection (D-003).
- Passwords: `crypto.scrypt` from `node:crypto`. Sessions: random 256-bit tokens; only SHA-256 hashes stored.
- Layout:

  | Path | Purpose |
  | --- | --- |
  | `src/server.ts`, `src/app.ts` | Entry point and Fastify app factory (`buildApp(config)` for tests) |
  | `src/config.ts` | Environment parsing and validation |
  | `src/platform/` | Control-plane DB: tenant registry, provisioning, tenant resolution |
  | `src/db/` | Tenant DB adapter, connection router, forward-only migrations |
  | `src/modules/{auth,accounts,catalog,pricing,ordering,admin,audit}/` | Domain modules (routes + services + repositories) |
  | `src/web/` | HTML rendering, templates, static CSS/JS |
  | `src/cli/` | `tenant:create`, `user:create`, `seed`, `migrate` commands |
  | `seed/` | Fictional seed data and generated sample documents |
  | `openapi/openapi.yaml` | OpenAPI 3.1 contract |
  | `tests/unit/`, `tests/e2e/`, `tests/README.md` | Permanent tests and catalog |
  | `data/` | Runtime data directory (git-ignored) |

- `index.html` at the repository root stays unchanged so GitHub Pages keeps serving the landing page.

### 2.2 Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `FOUNDRY_DATA_DIR` | `data` | Holds `platform.sqlite`, `tenants/<tenantId>.sqlite`, `tenants/<tenantId>/files/` |
| `FOUNDRY_PORT` | `3000` | HTTP port |
| `FOUNDRY_HOST` | `127.0.0.1` | Bind address |
| `FOUNDRY_DEMO_PASSWORD` | none | Password assigned to every seeded demo user. `npm run seed` fails with a clear message if unset. Never committed. |
| `FOUNDRY_SECURE_COOKIES` | `false` | Set `true` behind HTTPS |

No secrets or credentials have defaults in code. `.env.example` lists variable names only.

### 2.3 Tenancy, silo-readiness, and mechanical isolation (D-003)

- **Control plane** (`platform.sqlite`): `tenants` (`id` UUID, `slug` unique, lowercase `[a-z0-9-]{2,40}`, `name`, `status` `active` \| `suspended`, `currency` ISO-4217, `created_at`) and `platform_audit_events`. It stores no catalog, account, pricing, or order data.
- **Tenant data plane**: one SQLite database file per tenant at `<FOUNDRY_DATA_DIR>/tenants/<tenantId>.sqlite`, plus document files under `tenants/<tenantId>/files/`. Tenant tables carry **no** `tenant_id` column; the database boundary is the isolation.
- **Tenant resolution**: the tenant slug is the first path segment (`/t/<slug>/...` for pages, `/v1/t/<slug>/...` for the API). Unknown or suspended slugs return `404` with the same body. Resolution yields a `TenantContext { tenant, db, fileRoot }`.
- **Connection router** (`src/db/router.ts`): the only code that opens tenant databases. It maps `tenantId` → database location (a file path now; a connection string later for a dedicated PostgreSQL database or deployment). Domain services receive a `TenantContext` and never open databases or accept a tenant identifier from request bodies or query strings.
- **Silo graduation**: moving a tenant to a dedicated deployment = copy its `.sqlite` file and `files/` directory, register it in that deployment's control plane. No application code changes.
- **Sessions are tenant-bound**: a session cookie is named per tenant (`foundry_session_<slug>`) and stored in that tenant's DB, so a session from tenant A is simply unknown in tenant B.
- **Cross-tenant probes**: any record ID belonging to another tenant, requested under this tenant's path, returns `404` (never `403`, never data).
- Startup and `migrate` apply pending migrations to the control plane and every registered tenant database.

### 2.4 Tenant data model (migration `tenant/0001_m1_core.sql`)

Forward-only, idempotent (`IF NOT EXISTS`), recorded in `schema_migrations`, foreign keys enforced. IDs are text UUIDs unless noted. Timestamps are UTC ISO-8601. Business dates are `YYYY-MM-DD`; "today" comes from an injectable clock (overridable in tests only). Money is stored as integer minor units (`*_minor`) plus the tenant currency. Quantities and UOM factors are stored as integer **thousandths** (`*_milli`, so 1.5 = 1500) to avoid floating-point drift.

| Table | Key columns |
| --- | --- |
| `users` | `id`, `email` (normalized lowercase, unique), `display_name`, `password_hash`, `password_salt`, `role` (`distributor_admin` \| `distributor_staff` \| `buyer`), `company_id` (required for `buyer`, null otherwise), `status` (`active` \| `disabled`), timestamps |
| `sessions` | `token_hash` PK, `user_id`, `csrf_token`, `created_at`, `expires_at` |
| `companies` | `id`, `account_number` (unique), `name`, `status` (`active` \| `inactive`), `default_payment_terms_code`, timestamps |
| `company_locations` | `id`, `company_id`, `kind` (`branch` \| `job_site`), `code`, `name`, `address_line1`, `address_line2`, `city`, `region`, `postal_code`, `country`, `status`; unique (`company_id`, `code`) |
| `company_payment_terms` | `company_id`, `terms_code`; allowed terms per company |
| `payment_terms` | `code` PK (`PREPAID`, `NET_15`, `NET_30`, `NET_45`, `NET_60`), `label`, `net_days`, `sort_order` |
| `uoms` | `code` PK (`EA`, `BX`, `CS`, `PL`, `LF`, `FT`, `LB`, ...), `label` |
| `categories` | `id`, `name`, `parent_id` |
| `skus` | `id`, `sku` (distributor SKU, unique, stored uppercase), `name`, `description`, `category_id`, `manufacturer_name`, `manufacturer_part_number`, `base_uom_code`, `default_sell_uom_code`, `status` (`active` \| `discontinued`), timestamps |
| `sku_uoms` | `sku_id`, `uom_code`, `factor_to_base_milli` (> 0; base UOM = 1000), `sellable` (0/1), `min_qty_milli`, `qty_increment_milli`; PK (`sku_id`, `uom_code`) |
| `attribute_definitions` | `id`, `code` (unique), `label`, `data_type` (`text` \| `number` \| `enum`), `unit`, `filterable` (0/1), `sort_order` |
| `attribute_options` | `attribute_id`, `value`, `sort_order` (enum attributes) |
| `sku_attribute_values` | `sku_id`, `attribute_id`, `value_text`, `value_number_milli` (numbers stored ×1000 for range filters); PK (`sku_id`, `attribute_id`) |
| `part_cross_references` | `id`, `sku_id`, `kind` (`manufacturer` \| `distributor` \| `customer`), `company_id` (required iff `kind = customer`), `part_number`, `part_number_normalized`, `label`; unique (`kind`, `company_id`, `part_number_normalized`) for customer refs, unique (`kind`, `part_number_normalized`, `sku_id`) otherwise |
| `sku_documents` | `id`, `sku_id`, `kind` (`spec_sheet` \| `sds` \| `cad` \| `other`), `title`, `original_filename` (sanitized), `storage_key` (random 128-bit hex + extension), `content_type` (detected), `byte_size`, `sha256`, `created_by`, `created_at` |
| `price_lists` | `id`, `name`, `kind` (`list` \| `break` \| `contract`), `company_id` (required iff `contract`), `location_id` (optional, contract only; must belong to `company_id`), `effective_from`, `effective_to` (nullable), `status` (`active` \| `inactive`), timestamps |
| `price_list_items` | `id`, `price_list_id`, `sku_id`, `uom_code`, `min_qty_milli` (≥ 1000; list prices use 1000), `unit_price_minor` (≥ 0); unique (`price_list_id`, `sku_id`, `uom_code`, `min_qty_milli`) |
| `carts` | `id`, `user_id` (unique), `location_id`, `updated_at` |
| `cart_lines` | `id`, `cart_id`, `sku_id`, `uom_code`, `qty_milli`, `created_at`; unique (`cart_id`, `sku_id`, `uom_code`) |
| `order_sequences` | `kind` (`order` \| `rfq`) PK, `next_value` |
| `orders` | `id`, `number` (`SO-000001` / `RFQ-000001`, unique), `kind` (`order` \| `rfq`), `company_id`, `location_id`, `buyer_user_id`, `po_number`, `payment_terms_code`, `requested_date` (nullable), `notes`, `status`, `currency`, `subtotal_minor`, `quoted_total_minor` (RFQ only), `quote_valid_until`, `quote_note`, `created_at`, `updated_at`, `version` |
| `order_lines` | `id`, `order_id`, `line_number`, `sku_id`, `sku_snapshot`, `name_snapshot`, `uom_code`, `qty_milli`, `base_qty_milli`, `unit_price_minor`, `price_source` (`contract` \| `quantity_break` \| `list`), `price_list_id`, `line_total_minor`, `quoted_unit_price_minor` (RFQ only) |
| `order_status_events` | `id`, `order_id`, `from_status`, `to_status`, `note`, `actor_user_id`, `created_at`; append-only |
| `audit_events` | `id`, `actor_user_id`, `action`, `target_type`, `target_id`, `summary`, `created_at`; append-only; never stores passwords or tokens |

Append-only tables (`audit_events`, `order_status_events`) reject `UPDATE` and `DELETE` via triggers.

### 2.5 Authentication, roles, and RBAC (D-004)

- Sign-in page `/t/<slug>/login`: email + password. Failure shows one generic message ("Email or password is incorrect.") regardless of which was wrong. Disabled users and users of inactive companies cannot sign in.
- Session: HttpOnly, `SameSite=Lax`, `Secure` when `FOUNDRY_SECURE_COOKIES=true`, 12-hour absolute expiry. Sign-out deletes the session.
- Every state-changing request (form or API) requires the session's CSRF token (hidden field `_csrf` or header `X-CSRF-Token`); mismatch → `403`.
- Login throttling: after 10 failed attempts for the same tenant + email within 15 minutes, further attempts return `429` until the window passes (in-memory counter).
- Passwords: minimum 12 characters; stored as scrypt hash with per-user random salt.

| Capability | distributor_admin | distributor_staff | buyer |
| --- | --- | --- | --- |
| Browse catalog, search, view documents | yes | yes | yes (active SKUs only) |
| See resolved prices | yes (any company via `?companyId=`) | yes (any company via `?companyId=`) | own company only |
| Cart, quick order, submit order/RFQ | no | no | yes |
| View own company's orders/RFQs | — | — | yes |
| View all orders/RFQs, change status, quote RFQs | yes | yes | no |
| Manage companies, locations, buyers, catalog, pricing, documents | yes | read-only | no |
| View audit events | yes | no | no |

- Deny by default: every route declares its allowed roles; unauthenticated page requests redirect to the tenant login, unauthenticated API requests get `401`; authenticated but disallowed gets `403`.
- Buyers can never read another company's contract prices, customer part numbers, carts, orders, or RFQs (`404`).

### 2.6 Account hierarchy

- `Company → Branches / Job Sites → Buyers`. A buyer belongs to exactly one company. A buyer may ship to any **active** location of their own company.
- Company `inactive` blocks sign-in for its buyers and blocks new submissions.

### 2.7 Catalog, UOM, cross-references, documents, and search (D-006)

- **UOM**: each SKU has a base UOM and one or more SKU UOMs with `factor_to_base`. Example: base `EA`; `BX` = 100 EA; `PL` = 4,800 EA; `LF` for linear goods. `base_qty = qty × factor_to_base`. Order quantity must be ≥ `min_qty` and a whole multiple of `qty_increment` for that SKU UOM. Only `sellable` UOMs can be ordered.
- **Line totals**: `line_total_minor = round_half_up(unit_price_minor × qty_milli / 1000)`. Unit prices are per the ordered UOM (no implicit conversion of prices between UOMs).
- **Part-number normalization**: uppercase, remove spaces, hyphens, underscores, periods, and slashes. `abc-123`, `ABC 123`, and `abc123` match the same reference.
- **Cross-references**: manufacturer and distributor references are visible to all users of the tenant. Customer references are visible and searchable only for the buyer's own company (staff/admin see all within the tenant).
- **Search** (`GET` catalog with `q`): matches, case-insensitively, distributor SKU, SKU name, description, manufacturer name, manufacturer part number, and cross-references (normalized exact match ranked first, then normalized prefix, then substring on name/description). Results are paginated (default 25, max 100).
- **Parametric filters**: `attr.<code>=<value>` (repeatable; multiple values for one attribute are OR; different attributes are AND), numeric range `attr.<code>.min` / `attr.<code>.max`, plus `category=<id>`. Filter facets list filterable attributes with counts for the current result set.
- **Documents**: admin uploads PDF, PNG, JPEG, DXF, DWG, or STEP files (≤ 20 MiB), validated by extension and magic bytes where a signature exists; stored under the tenant's `files/` directory with a random key. Served only to signed-in users of the same tenant via `Content-Disposition: attachment` for CAD types and `inline` for PDF/images, with `X-Content-Type-Options: nosniff`. Never served from a static path.

### 2.8 Deterministic pricing resolution (D-005)

`resolvePrice({ companyId, locationId?, skuId, uomCode, qty, date })` returns `{ unitPriceMinor, currency, source, priceListId, tierMinQty }` or `price_unavailable`.

1. **Customer contract price**: active `contract` price lists for this company, effective on `date` (`effective_from ≤ date ≤ effective_to`, open-ended if null), with items for this SKU + UOM. Consider location-specific lists for `locationId` first, then company-wide lists. Within the chosen scope, pick the item with the greatest `min_qty ≤ qty`. If the quantity is below every contract tier in that scope, try the next scope; if none applies, fall through.
2. **Quantity/pack break**: active `break` price lists (tenant-wide), effective on `date`, items for this SKU + UOM; pick greatest `min_qty ≤ qty`. If none, fall through.
3. **List price**: active `list` price lists, effective on `date`, item for this SKU + UOM with `min_qty = 1`.
4. Otherwise `price_unavailable`: the SKU cannot be ordered in that UOM; it can still be added to an **RFQ**.

Determinism rules: at most one active `list` price list may cover a given date, and overlapping active contract lists with the same company, location scope, SKU, UOM, and tier are rejected on write with `409 price_overlap`. If legacy overlap exists, ties resolve by latest `effective_from`, then lowest `price_list_id`. Discontinued SKUs are `price_unavailable` and hidden from buyers.

Prices are resolved on every cart view and re-resolved at submission; submitted lines store the snapshot (`unit_price_minor`, `price_source`, `price_list_id`).

### 2.9 Cart, quick order, and submission (D-007)

- **Cart**: one per buyer. Lines show SKU, name, UOM selector (sellable UOMs), quantity, resolved unit price with source label (`Contract price`, `Quantity break`, `List price`), line total, and base-UOM equivalent. Changing UOM re-prices the line. Subtotal = sum of line totals. Cart is revalidated on view (discontinued SKUs flagged).
- **Quick-order grid** (`/t/<slug>/quick-order`): 10 empty rows of `Part number`, `Quantity`, `UOM` (optional; defaults to the SKU's default sell UOM), plus **Bulk paste** (tab-, comma-, or semicolon-separated lines, optional header row) and **CSV upload** (header `part_number,quantity,uom`; `uom` optional). Limit 200 rows and 1 MiB per upload.
- Part-number matching order: distributor SKU → distributor cross-reference → manufacturer part number / manufacturer cross-reference → the buyer's company customer cross-reference. If a normalized part number matches more than one SKU, the row is an error `ambiguous_part_number` listing candidates.
- **Preview** validates every row and shows per-row status (`ok`, `unknown_part_number`, `ambiguous_part_number`, `invalid_quantity`, `invalid_uom`, `quantity_rule`, `discontinued`, `price_unavailable`) with the resolved price for `ok` rows. Nothing is added until the buyer clicks **Add valid rows to cart**; invalid rows are never added and remain listed.
- **Checkout** (`/t/<slug>/checkout`): choose **Submit order** or **Request quote (RFQ)**; fields: `PO number` (required for orders, max 50 chars; optional for RFQs), `Ship to` (active location of the buyer's company, required), `Payment terms` (required for orders; must be one of the company's allowed terms; optional for RFQs), `Requested date` (optional), `Notes` (optional, max 1000 chars). Review step shows lines, prices, subtotal, and selections before **Place order** / **Submit RFQ**.
- Submission is one transaction: re-resolve prices, reject if any line is invalid (`409` with line errors), create the order/RFQ with snapshots, record a status event, clear the cart. Double submission of the same checkout is prevented by a per-cart submission token (`409` on reuse).
- Orders with any `price_unavailable` line are rejected; RFQs accept them with the line marked `Price on request`.

### 2.10 Order and RFQ lifecycle

- Order statuses: `submitted → acknowledged → cancelled`; `submitted → cancelled`.
- RFQ statuses: `submitted → quoted → accepted | declined | cancelled`; `submitted → cancelled`; `quoted → cancelled`.
- Staff/admin change status with an optional note; quoting an RFQ sets `quoted_unit_price_minor` per line, `quoted_total_minor`, optional `quote_valid_until` and `quote_note`. Buyer **accepts** or **declines** a quote for their own company; accepting does not create an order in M1.
- Buyers see their own company's orders and RFQs; staff/admin see all within the tenant. Every transition writes `order_status_events`.

### 2.11 Distributor admin

- Admin pages under `/t/<slug>/admin`: **Companies** (create/edit, locations, allowed payment terms, default terms), **Buyers & staff** (create user with initial password, disable/enable, reset password), **Catalog** (SKUs, UOMs and conversions, attributes and values, cross-references, documents), **Pricing** (price lists and items, overlap errors shown inline), **Orders** and **RFQs** (list, filter by status/company, detail, status changes, quoting), **Audit log** (admin only).
- `distributor_staff` sees these pages read-only except order/RFQ handling.
- All admin writes go through the same services and validation as `/v1` and write `audit_events`.

### 2.12 Seed data and demo access

- `npm run seed` is idempotent (re-running does not duplicate) and creates:
  - Tenant `northline` — "Northline Industrial Supply" (fictional fastener/MRO distributor), currency `USD`.
  - Tenant `harbor` — "Harbor Building Materials" (fictional building-materials distributor), currency `CAD`.
  - Per tenant: 1 admin, 1 staff, 2 companies each with ≥ 2 locations (branch and job site) and ≥ 2 buyers, ≥ 25 SKUs across ≥ 3 categories with parametric attributes (e.g., diameter, length, material, grade, finish, thickness), multi-UOM conversions (EA/BX/CS/PL/LF), manufacturer and customer cross-references, list prices, quantity breaks, and company contract prices (including one location-specific contract), sample PDF spec sheet/SDS documents generated locally, and a few submitted orders and RFQs.
  - The same distributor SKU and a customer part number exist in both tenants with different prices, so isolation tests can prove no leakage.
- Demo users use `@example.com` addresses (e.g., `admin@northline.example.com`, `buyer1@northline.example.com`). All names, companies, and addresses are fictional; no phone numbers.
- Demo passwords come only from `FOUNDRY_DEMO_PASSWORD`.

### 2.13 UI, copy, accessibility, and security headers

- Pages: tenant login; **Catalog** (search box, facet filters, results table with SKU, name, manufacturer PN, key attributes, price for the selected UOM); **SKU detail** (attributes, UOM table with conversions, cross-references the viewer may see, documents, price by UOM and quantity, add to cart); **Quick order**; **Cart**; **Checkout** and review; **My orders** / **My quotes** and detail; admin pages (§2.11).
- Header shows tenant name, signed-in user, role, and **Sign out**. Staff/admin see company selector for price preview.
- Copy uses plain B2B labels: "Contract price", "Quantity break", "List price", "Request quote (RFQ)", "PO number", "Ship to", "Payment terms".
- Accessible: semantic landmarks, labelled inputs, visible focus, keyboard-operable controls, WCAG AA contrast, errors announced in text (not color alone). Usable at 390×844 with no horizontal page overflow (tables scroll inside their own container). Works without JavaScript except optional paste convenience (paste also works through a textarea form post).
- Security headers on all responses: `Content-Security-Policy: default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `X-Frame-Options: DENY`. No third-party requests from any page.
- HTML output is escaped by default; SQL uses bound parameters only.

## 3. Technical Contract

### 3.1 REST API (`/v1`, OpenAPI 3.1)

JSON API under `/v1/t/<slug>/...`, cookie session auth (same sessions as pages), CSRF header on writes. Errors: `{ "error": { "code": "<snake_case>", "message": "<safe text>", "details"?: ... } }`. Lists: `?limit=&offset=` returning `{ items, total, limit, offset }`. Contract committed at `openapi/openapi.yaml` and served at `GET /v1/openapi.json`. A checked-in script regenerates nothing implicitly; CI fails if route schemas and the committed OpenAPI drift (a unit test compares registered routes with the spec paths).

| Method & path (relative to `/v1/t/<slug>`) | Roles | Purpose |
| --- | --- | --- |
| `POST /auth/login`, `POST /auth/logout`, `GET /auth/me` | public / signed-in | Session lifecycle; `me` returns user, role, company, CSRF token |
| `GET /catalog/skus` | all signed-in | Search: `q`, `category`, `attr.*`, `companyId` (staff/admin), `locationId`, `uom`, `qty`, paging |
| `GET /catalog/skus/{skuId}` | all signed-in | SKU detail with UOMs, attributes, visible cross-references, documents, prices |
| `GET /catalog/facets` | all signed-in | Filterable attributes and counts |
| `GET /catalog/lookup?partNumber=` | all signed-in | Normalized part-number resolution |
| `GET /catalog/documents/{documentId}` | all signed-in | Download/inline document |
| `POST /pricing/resolve` | all signed-in | Resolve price for sku, uom, qty, location (buyers: own company) |
| `GET /account/locations`, `GET /account/payment-terms` | buyer | Own company's active locations and allowed terms |
| `GET /cart`, `POST /cart/lines`, `PATCH /cart/lines/{lineId}`, `DELETE /cart/lines/{lineId}`, `DELETE /cart` | buyer | Cart |
| `POST /cart/quick-order/preview`, `POST /cart/quick-order/add` | buyer | Rows JSON or CSV (`text/csv`) |
| `POST /checkout/submit` | buyer | `{ kind: order\|rfq, poNumber?, locationId, paymentTermsCode?, requestedDate?, notes?, submissionToken }` |
| `GET /orders`, `GET /orders/{orderId}` | signed-in | Buyer: own company; staff/admin: all; filters `kind`, `status`, `companyId` |
| `POST /orders/{orderId}/status` | staff/admin | Status transition with note |
| `POST /orders/{orderId}/quote` | staff/admin | Quote RFQ lines |
| `POST /orders/{orderId}/quote-response` | buyer | `{ decision: accept\|decline }` |
| `GET/POST/PATCH /admin/companies`, `/admin/companies/{id}/locations`, `/admin/companies/{id}/payment-terms` | admin (GET staff) | Accounts |
| `GET/POST/PATCH /admin/users` | admin (GET staff) | Users |
| `GET/POST/PATCH /admin/skus`, `/admin/skus/{id}/uoms`, `/admin/skus/{id}/attributes`, `/admin/skus/{id}/cross-references`, `/admin/skus/{id}/documents` | admin (GET staff) | Catalog |
| `GET/POST/PATCH /admin/attributes`, `/admin/categories` | admin (GET staff) | Catalog metadata |
| `GET/POST/PATCH /admin/price-lists`, `/admin/price-lists/{id}/items` | admin (GET staff) | Pricing |
| `GET /admin/audit-events` | admin | Audit log |

Platform provisioning is CLI-only in M1 (`npm run tenant:create -- --slug <slug> --name "<name>" --currency <ISO>`, `npm run user:create -- --tenant <slug> --email <email> --role distributor_admin`, password read from `FOUNDRY_NEW_USER_PASSWORD`). No platform HTTP endpoint.

### 3.2 Dependencies

Runtime: `fastify` 5.x, `@fastify/cookie`, `@fastify/multipart`, `@fastify/static`, `zod`. Dev: `typescript`, `tsx`, `@playwright/test`, `yaml` (OpenAPI parsing in tests). Use `node:sqlite`, `node:crypto`, and `node:test`. No ORMs, no native addons, no UI frameworks. Commit `package-lock.json`.

### 3.3 Commands

`npm run build` (tsc), `npm start`, `npm run dev`, `npm run migrate`, `npm run seed`, `npm run tenant:create`, `npm run user:create`, `npm test` (unit), `npm run test:e2e` (Playwright, starts the app against a temporary seeded data dir). Update `AGENTS.md` "Setup and commands" and `README.md` with these commands and demo sign-in instructions (variable names only, no password values).

### 3.4 Implementation plan and PR split

One PR is preferred. If review size requires it, split into at most three sequential PRs against the same frozen spec: (1) platform/tenancy, auth, RBAC, seed skeleton; (2) accounts, catalog, search, pricing, documents; (3) cart, quick order, checkout, orders/RFQs, admin UI. Each PR keeps CI green; the spec is deleted only after the final PR merges.

### 3.5 Files

| File | Change |
| --- | --- |
| `package.json`, `package-lock.json`, `tsconfig*.json`, `playwright.config.ts` | New application tooling |
| `src/**`, `seed/**`, `openapi/openapi.yaml`, `.env.example` | New application |
| `.gitignore` | Ignore `data/` (already ignores `*.sqlite`, `.env`) |
| `tests/unit/**` | `@Code` permanent unit tests |
| `tests/e2e/**` | `@Test` permanent black-box tests |
| `tests/README.md`, `README.md`, `AGENTS.md` | Commands and test catalog |
| `index.html`, `.github/workflows/ci.yml` | Must stay unchanged (CI already runs build/test/e2e scripts when present) |

### 3.6 Compatibility

Current Chromium, Firefox, and Safari; desktop and 390 px mobile widths. Node.js 22. GitHub Pages landing page unaffected.

## 4. Acceptance Criteria

Each criterion is pass/fail from outside the code. `[unit]` criteria become permanent tests in `tests/unit/` owned by `@Code`; `[e2e]` criteria become permanent black-box tests in `tests/e2e/` owned by `@Test`, written from this spec. Both update `tests/README.md` and run in CI.

- **AC-1 `[unit]`:** `migrate` creates the control-plane DB and one database file per registered tenant, applies migrations forward-only and idempotently with foreign keys enforced, and append-only triggers reject `UPDATE`/`DELETE` on `audit_events` and `order_status_events`. Tenant databases contain no `tenant_id` columns.
- **AC-2 `[unit]`:** Mechanical isolation: tenant databases are separate files; the router opens only the resolved tenant's database; a record ID created in tenant A is not found when queried through tenant B's context; deleting or corrupting tenant B's file does not affect tenant A; unknown and suspended slugs resolve to `404` identically.
- **AC-3 `[unit]`:** Provisioning CLI creates a tenant with its own migrated database and an initial admin; duplicate slugs and invalid slugs are rejected; `seed` fails clearly without `FOUNDRY_DEMO_PASSWORD` and is idempotent.
- **AC-4 `[unit]`:** Auth: passwords stored only as salted scrypt hashes; login sets an HttpOnly tenant-named cookie; wrong password, unknown email, disabled user, and inactive company all fail with the same generic error; a session from tenant A is rejected under tenant B; logout invalidates the session; expired sessions are rejected; writes without a valid CSRF token return `403`; the 11th failed login in 15 minutes returns `429`.
- **AC-5 `[unit]`:** RBAC matrix in §2.5 holds for every API route: unauthenticated `401`, disallowed role `403`, staff read-only on admin resources, buyers limited to their own company (other companies' prices, customer part numbers, orders, and RFQs return `404`).
- **AC-6 `[unit]`:** Pricing resolution follows §2.8 exactly: location-specific contract beats company-wide contract beats quantity break beats list; tier selection uses greatest `min_qty ≤ qty`; quantity below all contract tiers falls through; effective dates are honored; overlapping contract writes return `409 price_overlap`; missing prices return `price_unavailable`; line totals round half up in minor units.
- **AC-7 `[unit]`:** UOM: conversions compute base quantities from `factor_to_base`; non-sellable UOMs, quantities below `min_qty`, and quantities not matching `qty_increment` are rejected with `quantity_rule`/`invalid_uom`.
- **AC-8 `[unit]`:** Part-number lookup normalizes case and separators, resolves distributor SKU, distributor, manufacturer, and the buyer's own customer cross-references in the §2.9 order, never resolves another company's customer part number for a buyer, and reports ambiguous matches.
- **AC-9 `[unit]`:** Search returns keyword matches on SKU, name, description, manufacturer, and part numbers; parametric filters combine with OR within an attribute and AND across attributes; numeric ranges work; discontinued SKUs are hidden from buyers; pagination limits are enforced.
- **AC-10 `[unit]`:** Quick order preview parses typed rows, tab/comma/semicolon paste, and CSV with optional header and UOM; reports each row status from §2.9; enforces the 200-row and 1 MiB limits; adding adds only `ok` rows.
- **AC-11 `[unit]`:** Submission: orders require PO number, own-company active ship-to location, and allowed payment terms; RFQs allow missing PO and terms; prices are re-resolved and snapshotted with source; orders with `price_unavailable` lines are rejected while RFQs accept them; submission is atomic, clears the cart, assigns sequential `SO-`/`RFQ-` numbers, and rejects reused submission tokens.
- **AC-12 `[unit]`:** Lifecycle: only transitions in §2.10 succeed; quoting stores quoted prices and total; buyers can accept/decline only their own company's quoted RFQs; every transition writes a status event.
- **AC-13 `[unit]`:** Documents: allowed types accepted, disallowed/oversized/mismatched files rejected; storage keys are random and files live under the tenant directory; downloads require a same-tenant session and send `nosniff`; files are not reachable via static paths.
- **AC-14 `[unit]`:** Seed creates both tenants with the §2.12 contents, only `@example.com` addresses and fictional data, and the shared SKU/customer part number exists in both tenants with different prices.
- **AC-15 `[unit]`:** Every registered route appears in `openapi/openapi.yaml` and vice versa; `GET /v1/openapi.json` serves OpenAPI 3.1; error responses use the §3.1 envelope.
- **AC-16 `[e2e]`:** A buyer signs in to `northline`, searches by keyword, applies parametric filters, opens a SKU, sees attributes, UOM conversions, cross-references, and document links, downloads a document, and sees the resolved price with its source label change by quantity and UOM.
- **AC-17 `[e2e]`:** A buyer uses quick order with typed rows, bulk paste, and CSV upload; invalid rows show their errors and are not added; valid rows reach the cart; changing UOM in the cart re-prices the line.
- **AC-18 `[e2e]`:** A buyer submits an order with PO number, ship-to location, and payment terms, sees the confirmation and the order in **My orders**; submits an RFQ; staff quotes it; the buyer accepts the quote; invalid checkout selections (other company's location, disallowed terms, missing PO on an order) are rejected with visible errors.
- **AC-19 `[e2e]`:** A distributor admin creates a company, location, and buyer, edits a SKU with UOMs and attributes, adds a contract price, uploads a document, and sees submitted orders and RFQs; staff can view but not edit admin resources; buyers cannot open admin pages.
- **AC-20 `[e2e]`:** Cross-tenant isolation through the UI and API: signing in to `northline` and requesting `harbor` pages, API resources, documents, or record IDs (including the shared SKU) never returns `harbor` data; the `northline` session is not accepted under `harbor`; prices shown for the shared SKU differ per tenant as seeded.
- **AC-21 `[e2e]`:** Pages send the §2.13 security headers, load no third-party resources, are keyboard navigable with labelled controls, and have no horizontal page overflow at 390×844 on catalog, SKU detail, quick order, cart, checkout, and admin pages.
- **AC-22 `[ci]`:** `npm run build`, `npm test`, and `npm run test:e2e` pass in GitHub Actions; the secret/PII scan passes; no personal information, secrets, or committed credentials/demo passwords are introduced; commits use the noreply identity.
- **AC-23 `[manual-only: requires Safari/Firefox and physical devices not available in CI]`:** Spot-check buyer and admin flows in Safari and Firefox and on a physical mobile device.

## 5. Guardrails & Release Gate

- **Guardrails:** Tenant isolation is mechanical (separate database per tenant) and proven by CI tests; silo graduation requires no application rewrite; deny-by-default RBAC; no PII, secrets, or real customer data; no third-party tracking; `index.html` unchanged; minimal dependencies.
- **Tests:** permanent unit tests by `@Code` in `tests/unit/`; independent black-box E2E tests by `@Test` in `tests/e2e/`; both keep `tests/README.md` current; CI must pass.
- **Release gate:** merge only after CI pass, `@Code Planner` review, and independent QA PASS from `@Test`.
- **Approval:** none beyond the merge gate (no production deployment in M1).
- **Retry cap:** 3 fix cycles, then escalate to `@Code Planner`.
