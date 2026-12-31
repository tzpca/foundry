# Test Catalog

<!-- Starter template from tzpca/agent-config/templates/TESTS_README_TEMPLATE.md.
     Keep this file up to date in the same PR whenever permanent tests are
     added, changed, or removed. -->

Plain-English inventory of every permanent automated test that runs in GitHub
Actions CI for this repository.

## Permanent automated tests

No permanent application tests exist yet. Add rows to the table below when
tests are added.

| Test file | Type | What it verifies (plain English) | Owner |
| --- | --- | --- | --- |

## Manual-only or intentionally not automated

- Landing page appearance: check manually until automated browser tests are added.

## How to run

- Unit tests: command to be added with the application; CI runs `npm test` when that script exists.
- End-to-end tests: command to be added with the application; CI runs `npm run test:e2e` when that script exists.
- CI workflow: `.github/workflows/ci.yml`
