# Project Foundry — Design

**Code and permanent tests are the sole source of truth for what the project
does.** `DESIGN.md` is a compact (~1-page) guardrail document for what code
alone cannot express: principles, goals and non-goals, module boundaries, hard
constraints and hard-to-reverse decisions. Do not list features, files or user
flows here. Update it in place only when architecture, module boundaries,
constraints or hard-to-reverse decisions change—never as a per-PR changelog.

## Design principles

- Isolate each distributor tenant by default, and enforce that isolation on the
  server and in storage.
- Keep the design ready to run a tenant in a dedicated, siloed deployment as
  well as in shared infrastructure.
- Keep shared platform capabilities separate from requirements specific to
  industrial, MRO, and building-materials distribution.
- Prefer durable, well-defined interfaces and avoid unnecessary dependencies.

## Goals & Non-goals

**Goals**

- Provide a B2B e-commerce platform for regional industrial, MRO, and
  building-materials distributors.
- Refine product requirements through research into distributor and business
  buyer needs.

**Non-goals**

- Hosting the production e-commerce application or tenant data on GitHub Pages.

## Architecture & Module Boundaries

- **Modular monolith:** Node.js 22 + TypeScript + Fastify, server-rendered UI,
  versioned JSON API under `/v1/t/<tenant>/...` described by OpenAPI 3.1.
  Domain modules live in `src/modules/` (auth, accounts, catalog, pricing,
  ordering, admin, audit) so later capabilities (AI Inbox-to-Order, supplier
  catalog normalization, ERP sync) plug in behind the same API.
- **Control plane vs. tenant data plane:** `src/platform/` owns the tenant
  registry and provisioning. `src/db/` owns the connection router, the only
  code that opens tenant databases. Domain services receive a resolved tenant
  context and never take a tenant identifier from request input.
- **Static landing page:** `index.html` at the root is served by GitHub Pages
  and is separate from the application.

## Hard Constraints & Invariants

- **Accessibility:** Build user interfaces that support keyboard navigation,
  semantic markup, and sufficient color contrast.
- **Performance:** No numeric targets have been set; define them when expected
  workloads are known.
- **Privacy and security:** no personal information or secrets; never allow one
  tenant to read or modify another tenant's data without explicit authorization.
  Deny by default. No third-party tracking, CDNs, or external data services.
- **Money and quantities:** integer minor units for money; integer thousandths
  for quantities and UOM factors; no floating-point arithmetic on either.
- **Stack and dependencies:** Avoid adding dependencies unless they serve a
  clear need; prefer Node built-ins (`node:sqlite`, `node:crypto`, `node:test`).

## Testing & CI

- Unit tests: `tests/unit/` — `npm test` (`@Code`)
- E2E tests: `tests/e2e/` — `npm run test:e2e` (`@Test`)
- Test catalog: `tests/README.md`
- CI: `.github/workflows/ci.yml` (build, unit, E2E, secret/PII scan, noreply identity)

## Active Decisions

Only hard-to-reverse architectural choices. When a decision is reversed, mark
it `Superseded by D-00N` and move it to the archive below so the active list
stays short.

| ID | Date | Decision | Alternatives rejected | Status |
| --- | --- | --- | --- | --- |
| D-001 | 2026-12-31 | Multi-tenant platform that is ready for siloed tenant deployments, so distributors remain isolated | Single-tenant-only design, which would require duplicating the whole platform for every distributor | Active |
| D-002 | 2026-12-31 | **Stack:** Node.js 22 + TypeScript + Fastify modular monolith, server-rendered HTML with minimal progressive-enhancement JS, OpenAPI 3.1 `/v1` API | SPA framework or microservices (extra dependencies and ops cost without M1 need) | Active |
| D-003 | 2026-12-31 | **Database-per-tenant isolation:** a control-plane SQLite registry plus one `node:sqlite` database and file directory per tenant, reached only through a connection router keyed by tenant; tenant resolved from the URL slug; sessions stored per tenant. Silo graduation = move the tenant's database and files | Shared database with `tenant_id` filters or PostgreSQL RLS (isolation depends on every query/policy); schema-per-tenant (weaker file-level separation) | Active |
| D-004 | 2026-12-31 | **Auth:** email + password (scrypt), server-side sessions in HttpOnly cookies, CSRF tokens, roles `distributor_admin`, `distributor_staff`, `buyer`; tenant provisioning by CLI only | JWT in local storage; public platform admin API; self-service signup | Active |
| D-005 | 2026-12-31 | **Pricing:** price lists of kinds `list`, `break`, `contract` with dated tiers per SKU + UOM; deterministic precedence location contract → company contract → quantity/pack break → list; overlaps rejected on write | Rule engine or customer-specific price copies per SKU | Active |
| D-006 | 2026-12-31 | **Catalog model:** SKU with base UOM and per-SKU UOM conversion factors, typed parametric attributes, normalized part-number cross-references (manufacturer, distributor, company-scoped customer) | Free-text attributes; search-engine dependency | Active |
| D-007 | 2026-12-31 | **Orders and RFQs** share one record model with `kind`, snapshotted line prices and price source, and append-only status events | Separate tables/flows for quotes and orders | Active |
| D-008 | 2026-12-31 | **Documents** stored on local disk under each tenant's directory with random keys, served only through authorized routes | Database blobs; object storage service | Active |

<details>
<summary>Archived decisions</summary>

| ID | Date | Decision | Alternatives rejected | Status |
| --- | --- | --- | --- | --- |
| — | — | No archived decisions | — | — |

</details>
