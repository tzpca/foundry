# Project Foundry — Design

**Code and permanent tests are the sole source of truth for what the project
does.** `DESIGN.md` is a compact (~1-page) guardrail document for what code
alone cannot express: principles, goals and non-goals, module boundaries, hard
constraints and hard-to-reverse decisions. Do not list features, files or user
flows here. Update it in place only when architecture, module boundaries,
constraints or hard-to-reverse decisions change—never as a per-PR changelog.

## Design principles

- Isolate each distributor tenant by default, and enforce that isolation on the
  server.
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

The detailed architecture and module boundaries have not been defined; they will
be recorded by `@Code Planner` as the project is planned. Tenant isolation must
be a boundary across storage, application logic, and integrations. Currently
the repository contains only a static landing page, which GitHub Pages serves
from the root of `main`.

## Hard Constraints & Invariants

- **Accessibility:** Build user interfaces that support keyboard navigation,
  semantic markup, and sufficient color contrast.
- **Performance:** No numeric targets have been set; define them when the
  application architecture and expected workloads are known.
- **Privacy and security:** no personal information or secrets; never allow one
  tenant to read or modify another tenant's data without explicit authorization.
- **Stack and dependencies:** The application stack has not been finalized.
  Avoid adding dependencies unless they serve a clear need.

## Testing & CI

- Unit tests: `tests/unit/` — command to be added with the application
- E2E tests: `tests/e2e/` — command to be added with the application
- Test catalog: `tests/README.md`
- CI: `.github/workflows/ci.yml`

## Active Decisions

Only hard-to-reverse architectural choices. When a decision is reversed, mark
it `Superseded by D-00N` and move it to the archive below so the active list
stays short.

| ID | Date | Decision | Alternatives rejected | Status |
| --- | --- | --- | --- | --- |
| D-001 | 2026-12-31 | Multi-tenant platform that is ready for siloed tenant deployments, so distributors remain isolated | Single-tenant-only design, which would require duplicating the whole platform for every distributor | Active |

<details>
<summary>Archived decisions</summary>

| ID | Date | Decision | Alternatives rejected | Status |
| --- | --- | --- | --- | --- |
| — | — | No archived decisions | — | — |

</details>
