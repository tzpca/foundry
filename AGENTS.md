# AGENTS.md — Project Foundry

Project rules for `tzpca/foundry`. Org-wide rules live in `tzpca/agent-config`
(`AGENTS.md`, `roster.yaml`, `workflows/build-workflow.md`). If this file
conflicts with a direct instruction from the Owner, the Owner's instruction
wins.

## Project

- **Purpose:** Project Foundry is a planned silo-ready multi-tenant vertical B2B
  e-commerce platform for regional industrial, MRO, and building-materials
  distributors.
- **Owner bot:** `project-foundry`
- **Live site / preview:** https://tzpca.github.io/foundry/ (initial project
  landing page only)
- **Design:** `DESIGN.md`
- **Specs:** `specs/` (active, unmerged work only; merged specs are deleted)

## Setup and commands

Requires Node.js 22.

```bash
npm ci
npm run build
npm start                 # after migrate + seed
npm run dev
npm run migrate
npm run seed              # requires FOUNDRY_DEMO_PASSWORD
npm run tenant:create -- --slug <slug> --name "<name>" --currency <ISO>
npm run user:create -- --tenant <slug> --email <email> --role distributor_admin
npm test                  # unit tests
npm run test:e2e          # Playwright specs in tests/e2e when present
python3 -m http.server 8000  # Local preview of the static landing page
```

Demo sign-in uses `@example.com` accounts on `/t/northline/login` and
`/t/harbor/login`. Passwords come only from `FOUNDRY_DEMO_PASSWORD`.
`user:create` and `tenant:create` read `FOUNDRY_NEW_USER_PASSWORD`.

## Layout

| Path | Purpose |
| --- | --- |
| `README.md` | Project overview |
| `index.html` | Static landing page published with GitHub Pages |
| `DESIGN.md` | Project design guardrails |
| `specs/` | Active feature specs and the reusable spec template |
| `tests/` | Permanent tests and the test catalog |
| `.github/workflows/ci.yml` | GitHub Actions CI |

## Rules for this project

- Follow the v2 build workflow in `tzpca/agent-config/workflows/build-workflow.md`. The
  full path uses a frozen spec and independent QA by `@Test`. The fast path (copy/doc
  tweaks, CI/config tweaks, test-only fixes, small single-concern bugfixes) goes Project
  Manager → Code → Code Planner, with no spec and no `@Test`.
- Code and permanent tests are the sole source of truth for what this project
  does. A feature spec is the source of truth only while its change is in
  flight. Keep `DESIGN.md` a compact (~1-page) guardrail document; update it
  in place only when architecture, constraints or hard-to-reverse decisions
  change.
- `specs/` holds only active, unmerged full-path work. `@Code Planner` writes each spec
  once and freezes it at one commit SHA; delete the spec on merge. Fast-path changes use
  the intake Issue and have no spec file.
- Track tasks, bugs and blockers in GitHub Issues; use the uniform handoff
  envelope and closed `state` list in
  `tzpca/agent-config/standards/handoffs.md`.
- Commit as `tzpca <370948749+tzpca@users.noreply.github.com>`.
- No personal information or secrets in code, docs, data files or commits.
- Keep each distributor tenant's data isolated from every other tenant's data.
- This repository and its GitHub Pages site are public. Use only synthetic data
  in tests and demos.

## Release

- Merge requires green CI and `@Code Planner` review. The full path also requires independent QA
  PASS from `@Test`; the fast path does not.
- On the full path, `@Test` must not re-run suites that CI already passed on the exact PR head SHA;
  its independent QA covers checks that CI does not cover.
- GitHub Pages publishes the static site from the root of `main`. Production
  deployments of the e-commerce platform, and risky releases (breaking changes,
  data or payment handling, security-sensitive changes), require the Owner's
  approval through the Project Manager.
