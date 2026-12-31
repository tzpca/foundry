# Reject overlapping quantity-break price lists — implementation spec

- **Repository:** `tzpca/foundry`, base `main` = `9ede970762899350aeaa4a70002c4225517576bd`
- **Suggested branch:** `fix/quantity-break-overlap`
- **Requested by:** project-foundry
- **Intake Issue:** https://github.com/tzpca/foundry/issues/5
- **Status:** ready for Code

## 1. Goal & Non-Goals

**Goal**

Enforce D-005 for quantity-break price lists: active break lists must not define
the same SKU, UOM, and quantity tier for the same date. `assertNoPriceOverlap`
currently checks only `list` and `contract` lists.

**Terminology:** the issue's `quantity_break` price lists are stored and sent
through the API as `kind: "break"`. `quantity_break` is only the resolution
`source` returned by `resolvePrice`. Check for `break`; do not add a new kind.

**Scope**

One small pre-M2 PR covering all service writes: `createPriceList`,
`updatePriceList`, and `upsertPriceListItem`, and therefore the API and admin
web routes that call them.

**Non-goals**

- Changing price resolution, precedence, or deterministic tie-breaking.
- Changing existing `list` or `contract` overlap rules.
- Schema changes, migrations, or automatic cleanup or rewriting of legacy data.
- New API fields, UI changes, or dependencies.
- Fixing unrelated existing update behavior (for example, how `updatePriceList`
  handles explicit `null` values or changes between kinds beyond overlap checks).
- Issue #6.

## 2. Behavior, Copy & Assets

Reject a conflicting quantity-break write with the existing error mechanism:

```text
HTTP 409
{ "error": { "code": "price_overlap", "message": "Overlapping quantity-break price for the same SKU, UOM, and tier." } }
```

Use 409, not 400, because this is the established overlap error for contracts
and list prices. The admin web form already renders `AppError` messages with
their status. No new assets or UI copy beyond this message.

## 3. Technical Contract

**Files allowed to change**

| File | Change |
| --- | --- |
| `src/modules/pricing/service.ts` | Add the `break` overlap check to `assertNoPriceOverlap`. |
| `tests/unit/quantity-break-overlap.test.ts` | New permanent service and API regression tests. |
| `tests/README.md` | Add the new test file to the catalog. |
| Existing `tests/unit/` fixtures or `openapi/openapi.yaml` | Only if needed: adjust fixtures that unintentionally create conflicting break tiers, or document the existing 409 response. Do not weaken existing assertions. |

**Files that must stay unchanged:** `DESIGN.md`, `index.html`,
`.github/workflows/ci.yml`, `src/db/`, `seed/`, `package.json`,
`package-lock.json`, and the route handlers in `src/api/` and `src/web/`.

**Overlap rule**

Two price items conflict if and only if all of the following hold:

1. They belong to two different price lists, and both lists are `active`.
2. Both lists have `kind === "break"`. Compare the resulting kind of the list
   being written with the stored kind of each other list.
3. Their effective date windows overlap, using the existing `rangesOverlap`.
   Both `effectiveFrom` and `effectiveTo` are inclusive. A `null` end is
   unbounded. Windows that share exactly one boundary day overlap; a window
   ending on 2027-01-31 and another starting on 2027-02-01 do not.
4. The items have the same `sku_id`, the same `uom_code`, and the same
   `min_qty_milli`.

Items are defined only by a minimum quantity; there is no stored maximum.
Different minimum quantities are therefore distinct, disjoint tiers for
validation purposes, matching the existing contract check and the issue's
requirement to accept disjoint quantity tiers. Resolution continues to choose
the greatest `min_qty_milli` that is less than or equal to the requested
quantity. Do not reject two break lists merely because they contain different
tiers for the same SKU and UOM.

Price values do not affect the decision: identical or different prices for the
same tier both conflict.

**Write paths**

- `POST /v1/t/:slug/admin/price-lists` (`createPriceList`) creates an empty
  list and already calls `assertNoPriceOverlap` with no items. Empty break
  lists remain allowed even when dates overlap. Keep this call so that if any
  items are passed through `assertNoPriceOverlap` for a new break list, they
  are checked too.
- `POST /v1/t/:slug/admin/price-lists/:id/items` (`upsertPriceListItem`)
  checks the resulting item set before inserting a new tier or changing an
  existing tier's price. A conflicting new tier is rejected.
- `PATCH /v1/t/:slug/admin/price-lists/:id` (`updatePriceList`) checks all
  stored items against the merged resulting state before updating. This covers
  changing dates, activating an inactive list, changing another kind to
  `break`, and other edits to a resulting active break list.
- The admin web routes `POST /t/:slug/admin/pricing` and
  `POST /t/:slug/admin/pricing/items` inherit the same service behavior.

**Invariants**

- Check before any write. A rejected write leaves `price_lists`,
  `price_list_items`, and audit events unchanged.
- Exclude the list itself by id, so a nonconflicting list can update its own
  metadata or item prices, and can contain multiple tiers for one SKU and UOM.
- If the resulting list is `inactive`, skip the check, as today. Inactive
  other lists never cause a conflict. Deactivating a list is therefore allowed,
  including for legacy overlapping data.
- Break lists are tenant-wide and are not partitioned by company or location.
  Do not compare break lists against `list` or `contract` lists; different
  kinds coexist through existing precedence.
- Use only the supplied tenant database. The same SKU code and tier in another
  tenant never conflict.
- Keep integer thousandths for quantities; compare stored values exactly.
- Legacy overlapping rows, if any, remain readable and resolve as before.
  Any subsequent write that leaves one of them active is checked under the new
  rule. An administrator can recover by deactivating one conflicting list.

**Dependencies:** none.

**Compatibility:** no request or response shape changes. Previously accepted
conflicting writes now return 409.

## 4. Acceptance Criteria

In test fixtures, account for the seeded open-ended break list (every seeded SKU,
`EA`, `min_qty_milli` 10000, from 2020-01-01). Use separate synthetic tiers or
deactivate the seeded break list in the test database so it does not mask the
behavior under test.

- **AC-1 `[unit]`:** Adding a tier through the service to a newly created active
  `break` list throws `AppError` 409 `price_overlap` when another active
  `break` list has an overlapping date window and the same SKU, UOM, and
  minimum quantity. Calling `assertNoPriceOverlap` for a new break list without
  an id and with a conflicting item also throws. Creating an empty break list
  over overlapping dates succeeds.
- **AC-2 `[unit]`:** Updating a break list is rejected with the same error when
  the resulting active list would conflict, including extending its dates into
  another list's window, activating an inactive list with conflicting items,
  and changing a populated non-break list to `break`. The stored lists, items,
  and audit events are unchanged after every rejected item or list write.
- **AC-3 `[unit]`:** Same-tier break lists are accepted when their date windows
  are before, after, or otherwise disjoint from each other. Windows sharing a
  single inclusive boundary day are rejected. Overlapping windows involving a
  `null` end are rejected; a bounded window entirely before an open-ended
  window is accepted.
- **AC-4 `[unit]`:** With overlapping dates, different minimum quantities for
  the same SKU and UOM are accepted across separate break lists and within one
  list. The same tier for a different SKU or a different UOM is accepted.
  Matching tiers in `list` or `contract` lists do not conflict with a break list.
- **AC-5 `[unit]`:** An active nonconflicting break list can be renamed and its
  own item price can be upserted. An inactive break list can receive a
  conflicting tier, and a conflicting active list can be deactivated, after
  which another active list can use that tier. Legacy overlapping rows inserted
  directly into a test database still resolve deterministically, and one of the
  lists can be deactivated.
- **AC-6 `[unit]`:** Through authenticated Fastify `inject` requests, a
  conflicting item `POST` and a conflicting list `PATCH` each return HTTP 409
  with body `{ "error": { "code": "price_overlap", "message": <non-empty string> } }`.
  API writes with non-overlapping dates or distinct tiers succeed. The same
  tier written in a second tenant (for example `harbor` after `northline`,
  using that tenant's own SKU id) succeeds.
- **AC-7 `[unit]`:** Existing `list` and `contract` overlap checks keep their
  behavior: a second active list price list over the same dates and a conflicting
  contract tier are both rejected with 409 `price_overlap`. Existing pricing
  tests, including `tests/unit/ac06-pricing.test.ts`, continue to pass.
- **AC-8 `[ci]`:** `npm run build`, `npm test`, and `npm run test:e2e` pass in
  GitHub Actions.
- **AC-9 `[ci]`:** No personal information or secrets are introduced in files,
  output, or the deployed site. Use synthetic data only, and commit with the
  required noreply identity.

## 5. Test Ownership & Release Gate

- `@Code` writes and owns permanent unit and API regression tests for
  AC-1–AC-7 in `tests/unit/quantity-break-overlap.test.ts`, run by `npm test`,
  and updates `tests/README.md`.
- No new E2E test is required: this is a write-validation fix verified through
  the service and API. `@Test` independently verifies the change and runs the
  existing tests in `tests/e2e/`, updating `tests/README.md` if it changes any
  E2E test.
- **Guardrails:** Tenant isolation, deny-by-default authorization, integer money
  and quantities, and no new dependencies, per `DESIGN.md` and `AGENTS.md`.
  This enforces existing D-005 and requires no `DESIGN.md` change.
- **Release gate:** Merge only after CI pass, `@Code Planner` review, and
  independent QA PASS from `@Test`. The implementation PR should reference
  `Closes #5`. Delete this spec on merge.
- **Approval:** None beyond the merge gate; this is a localized validation fix
  without a migration or production deployment.
- **Retry cap:** 3 fix cycles, then escalate to `@Code Planner`.
