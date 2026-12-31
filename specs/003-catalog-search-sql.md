# Indexed SQL catalog search — implementation spec

- **Repository:** `tzpca/foundry`, base `main` = `ab473ba1d50a1631d5604cb0d90c645d49273d39`
- **Suggested branch:** `fix/catalog-search-sql`
- **Requested by:** project-foundry
- **Intake Issue:** https://github.com/tzpca/foundry/issues/4
- **Status:** ready for Code

## 1. Goal, Scope & Non-Goals

**Goal:** Make catalog search and faceting scale beyond small demo catalogs by indexing the catalog tables and executing search in SQLite. Currently `searchSkus` loads every visible SKU and `searchSkus`/`catalogFacets` issue per-SKU and per-attribute queries.

**Scope:**
- Add secondary indexes in a new tenant migration.
- Move keyword and part-number matching, visibility, category filtering, parametric filtering, ranking, counting, pagination, and facet aggregation into SQL.
- Use the same implementation for the `/v1` catalog and facets APIs, the admin SKU API, the storefront catalog, and the admin catalog page.
- Preserve existing external behaviour. Deliver as one small pre-M2 PR.

**Non-goals:**
- Changing API contracts, search syntax, ranking, pricing, UI markup, or copy.
- Rewriting the separate exact-lookup service `src/modules/catalog/lookup.ts`, quick order, page-item pricing, or `skuDetail` rendering. Those existing page-scoped reads are not part of the search query-count requirement.
- Adding FTS, a search engine, caching, new dependencies, or new storefront pagination.
- Issues #5 and #6.

## 2. Behavior, Copy & Assets

No user-visible change, new copy, or new assets. Existing API responses and server-rendered storefront results and facets remain equivalent, including their order.

## 3. Technical Contract

### Files

| File | Change |
| --- | --- |
| `src/db/migrations/tenant/0002_catalog_search_indexes.sql` (new) | Add the secondary indexes below. |
| `src/db/sqlite.ts` | Register the compatibility scalar functions and sorting aggregate on every connection. |
| `src/modules/catalog/search.ts` | Implement shared SQL search, counting, and facets. |
| `src/api/front-routes.ts` | Switch `GET /v1/t/:slug/catalog/skus` and `GET /v1/t/:slug/catalog/facets` to calls that do not return all matched IDs. |
| `src/web/shop-pages.ts` | Switch the storefront catalog to the same calls. |
| `src/api/admin-routes.ts`, `src/web/admin-catalog-pages.ts` | Optionally switch to calls that omit matched IDs. No other changes. |
| `tests/unit/catalog-search-sql.test.ts` (new), `tests/README.md` | Permanent regression tests and catalog entries by `@Code`. |

Leave unchanged: `DESIGN.md`, existing migration `0001_m1_core.sql`, platform migrations, `openapi/openapi.yaml`, `src/http/parse.ts`, `src/modules/catalog/lookup.ts`, `src/modules/pricing/`, seed data, `index.html`, `.github/workflows/ci.yml`, and dependency manifests.

### Migration and indexes

```sql
CREATE INDEX IF NOT EXISTS idx_skus_status_sku
  ON skus(status, sku);
CREATE INDEX IF NOT EXISTS idx_skus_category_status
  ON skus(category_id, status);
CREATE INDEX IF NOT EXISTS idx_xref_part_number
  ON part_cross_references(part_number_normalized, sku_id);
CREATE INDEX IF NOT EXISTS idx_xref_sku
  ON part_cross_references(sku_id, part_number_normalized);
CREATE INDEX IF NOT EXISTS idx_sku_attr_text
  ON sku_attribute_values(attribute_id, value_text, sku_id);
CREATE INDEX IF NOT EXISTS idx_sku_attr_number
  ON sku_attribute_values(attribute_id, value_number_milli, sku_id);
```

- Apply through the existing migration runner to every existing and newly provisioned tenant database. The migration must be additive and harmless to rerun through that runner.
- Keep the two existing unique cross-reference indexes and the `sku_attribute_values(sku_id, attribute_id)` primary key.
- Do not add columns or change data. API responses spread the full SKU row, so adding columns would change the API. Do not put custom JavaScript functions into persistent indexes, triggers, or generated columns, so the database remains writable by ordinary SQLite tools during moves or restores.

### SQLite compatibility functions

SQLite's built-in `lower()` only handles ASCII, and `LIKE` treats `%` and `_` as wildcards. In the `SqliteDb` constructor, before the connection is used, register pure `node:sqlite` functions:

- Scalar functions using the existing JavaScript operations: `normalizePartNumber` from `src/crypto.ts`, Unicode `toLowerCase()`, and the existing numeric display conversion `String(value / 1000)`. Prefix and substring functions must implement JavaScript `startsWith` and `includes`, treating user input as literal text.
- An aggregate function that collects only `(id, sku, rank, rowid)` for matched SKUs, sorts with the existing comparator `a.rank - b.rank || a.sku.localeCompare(b.sku)`, and returns a JSON array of ordered IDs. `node:sqlite` does not expose custom collations; this keeps the existing locale-sensitive order inside SQL. Break complete ties by `rowid`, preserving the previous stable order. The aggregate on an empty set returns `[]`. Keep its accumulator local to each aggregation.
- Custom aggregates are available from Node 22.16.0 within the supported Node 22 line used by CI. If retaining compatibility with older Node 22 releases, an equivalent implementation is allowed only if matching, filtering, counting, facet aggregation, and page selection still occur in SQL and the same compatibility and query-count requirements hold.
- These functions must not run database queries. No new dependencies.

### Shared matched-set query

Build one parameterized query describing the matched SKUs and their rank. Use it for the page, the total, and the facets. Every caller-supplied value must be a bound parameter. Use `EXISTS` for cross-references and attributes so a SKU with several matching cross-references is counted once.

**Visibility and category**
- Buyers see only `skus.status = 'active'`. `distributor_admin` and `distributor_staff` see both active and discontinued SKUs.
- If `category` is a non-empty string, require `skus.category_id` to equal it. An empty or absent category does not filter.

**Keyword and part-number matching**
- If `q` is absent or `""`, every otherwise eligible SKU matches with rank 50.
- Otherwise set `needle = q.trim().toLowerCase()` and `normalized = normalizePartNumber(q)`. `normalizePartNumber` uppercases and removes spaces, `-`, `_`, `.`, and `/`; it does not separately trim other whitespace.
- A buyer cannot use a `customer` cross-reference unless its `company_id` equals the buyer's `companyId`. Use SQLite `IS` for this comparison to preserve the existing equality semantics if both values are null. Non-customer cross-references, and all cross-references for non-buyers, remain visible.
- Assign the first applicable rank with a SQL `CASE`:
  1. **Rank 1:** normalized `sku`, any visible cross-reference's `part_number_normalized`, or normalized `manufacturer_part_number` equals `normalized`.
  2. **Rank 2:** `normalized` is non-empty and either normalized `sku` or any visible cross-reference value starts with it. A prefix of only the SKU's own `manufacturer_part_number` is not rank 2.
  3. **Rank 3:** the lowercased concatenation of `sku`, `name`, `description`, `manufacturer_name`, and `manufacturer_part_number`, joined by single spaces in that order, contains `needle`; or any visible cross-reference value, lowercased, contains `normalized` lowercased.
  4. Otherwise exclude the SKU.
- Preserve existing behaviour for punctuation-only and whitespace-only queries that normalize to an empty string: no rank-2 prefix matches occur, and an empty `needle` or `normalized` substring matches as JavaScript `includes` does.

**Parametric attributes**
- Resolve the attribute definitions referenced by the request once per search call (preferably all in one query), by unique `attribute_definitions.code`.
- Skip an equality filter whose value list is empty, even if its attribute code is unknown.
- For any other equality filter, an unknown attribute or a missing SKU attribute value excludes the SKU. Values within one attribute are OR; different attributes, and equality filters combined with ranges, are AND.
- For each equality value, compute the display value as `String(value_number_milli / 1000)` when the definition is `number` and `value_number_milli` is not null; otherwise `value_text ?? ""`. The filter matches when the lowercased display value equals the lowercased filter value, **or** when the raw `value_text` exactly equals the filter value. Filtering also works for attributes whose `filterable` flag is 0.
- Every range filter, including one with neither bound, requires a known attribute and a SKU attribute row whose `value_number_milli` is not null. Compare integer thousandths against `min` and `max` inclusively when present. Do not add a data-type restriction to ranges.
- Bind large equality lists as one JSON parameter expanded with `json_each`, or otherwise stay within SQLite's variable limit without splitting the search into per-SKU queries.

**Pagination and totals**
- Order matched SKUs in SQL by rank and then the existing `localeCompare` SKU order, using the aggregate described above expanded with `json_each`, or an equivalent SQL ordering.
- Select full SKU rows only for the requested page, using SQL `LIMIT` and `OFFSET`. Every returned row contains exactly the existing `skus` columns and values.
- `total` is a SQL count over all matched SKUs before pagination. An offset beyond the end returns no items and the correct total.
- Preserve public request parsing: defaults limit 25 and offset 0; non-integer limit becomes 25; integer limits are clamped to 1–100; invalid or negative offsets become 0. An extremely large offset accepted by the existing parser (for example `1e21`) must still return an empty page rather than cause a SQLite binding error.

**Facets**
- Aggregate all filterable attributes in one SQL query using `GROUP BY` over the full matched set, not just the current page. Facets apply the same query, category, visibility, and active equality and range filters as the search.
- Return every `attribute_definitions` row with `filterable = 1`, ordered by `sort_order`, including definitions with an empty `values` array.
- Group by the same display value used for equality filters, using case-sensitive exact grouping. Skip empty display values; numeric zero is displayed as `"0"` and is counted.
- Return each value once with its number of matching SKUs. Preserve the existing order of facet values: first appearance in the ordered matched results (for example, `ORDER BY MIN(position)` over the ordered match positions).
- The facets API remains uncapped by the current 10,000-row page request: previously it already built facets from all `matchedIds`.

### Internal interfaces and callers

- Keep `searchSkus(db, viewer, input)` returning `{ items, total, matchedIds }`, with `matchedIds` containing all matched IDs in result order. Add an optional fourth argument, for example `{ omitMatchedIds: true }`, that skips that extra result and returns an empty `matchedIds`.
- Add `searchCatalogFacets(db, viewer, input)`, which computes facets directly from the shared matched-set subquery without transferring matched IDs to JavaScript.
- Use the omitting option in the SKU API, the storefront, and preferably the admin callers. Use `searchCatalogFacets` for the facets API (without running a separate SKU page search) and the storefront.
- If other code still needs `catalogFacets(db, skuIds)`, retain it as a compatibility wrapper that aggregates a single bound JSON list in SQL; otherwise it may be removed when no callers remain.

### Invariants

- For fixed filter parameters, the number of SQL statements executed by search and faceting is independent of the number of SKUs, cross-references, and attribute values. Faceting must also use a constant number of statements as the number of filterable attributes grows. A small number of statements per requested filter is acceptable, but there must be no statement per SKU or per SKU–attribute pair.
- Do not load full SKU rows outside the requested page into JavaScript. Arbitrary substring matching and custom locale ordering may still cause SQLite to examine many rows internally; do not require every substring query to use an index.
- Use only the tenant database supplied by the resolved tenant context. Do not add cross-tenant queries or shared caches.
- Keep integer thousandths for range comparisons. Numeric display conversion is formatting only.
- Catalog inserts and updates, including new cross-references and changed attribute values or SKU status, are visible to the next search without reindexing.

## 4. Acceptance Criteria

- **AC-1 `[unit]`:** Migration `0002_catalog_search_indexes.sql` creates all six indexes on a fresh tenant database and on an existing tenant database previously at `0001_m1_core.sql`, preserving existing catalog data and the two original unique indexes. Rerunning migrations is a no-op, and the platform database is unaffected. `EXPLAIN QUERY PLAN` shows the appropriate new index can serve a cross-reference lookup by `part_number_normalized`, cross-references by `sku_id`, and attribute lookups by `(attribute_id, value_number_milli)`.
- **AC-2 `[unit]`:** Keyword search matches each of the five searchable SKU fields case-insensitively, including Unicode letters such as `É`, across field boundaries, and treats `%`, `_`, quotes, and SQL-like input literally. Exact SKU, manufacturer part-number, and cross-reference matches rank before prefix matches, which rank before substring matches. Punctuation variants such as `ab-12.3` and `AB12 3` match the same part number. Empty, whitespace-only, and punctuation-only queries retain the behaviour defined above. A SKU matching several cross-references appears once.
- **AC-3 `[unit]`:** A buyer finds and counts SKUs through that buyer's own customer cross-references but not through another company's; staff and admin can find both. Buyers do not see discontinued SKUs in items, totals, or facets, while staff and admin do. Searching one tenant never returns another tenant's SKUs or cross-references. Category filtering remains exact.
- **AC-4 `[unit]`:** Combined parametric filters apply OR within one equality attribute and AND across attributes, ranges, category, and keyword. Range boundaries are inclusive; one-sided and empty ranges require a numeric attribute value. Empty equality lists are ignored; unknown attributes and missing values exclude SKUs. Numeric equality, case-insensitive text equality, and exact fallback matching on raw `value_text` behave as defined above.
- **AC-5 `[unit]`:** Walking all pages of a catalog containing mixed-case SKUs, punctuation, several relevance ranks, and more than one page returns every match exactly once in the existing order. The default page size is 25, limits above 100 are capped at 100, and an offset at or beyond the total (including `1e21`) returns an empty item list with the correct total. The `/v1` SKU response keeps its existing fields and pricing.
- **AC-6 `[unit]`:** Facets from the facets API and the storefront include all matching SKUs, including those beyond the first page, honor the active filters, preserve facet-definition and facet-value order, keep case-distinct values separate, omit empty values, count numeric zero, and retain filterable definitions with no values. After changing a SKU's status, a cross-reference, or an attribute value, the next search and facets reflect the change.
- **AC-7 `[unit]`:** With a fixed set of filters and several filterable attributes, instrument `SqliteDb` statement execution and compare a small synthetic catalog (for example 5 SKUs) with a larger one (for example 300 SKUs), each SKU having cross-references and attributes. For an empty query, a keyword search, a part-number search, a combined filtered search, the facets API, and the storefront search-plus-facets module calls, SQL execution counts remain constant and do not grow with catalog size. Growing only the number of filterable attributes also leaves the facet query count constant. The page query returns no more than `limit` full SKU rows, and production caller paths do not fetch all matched IDs.
- **AC-8 `[ci]`:** Build, all unit tests, and all existing E2E tests pass, including `tests/unit/ac09-search.test.ts`, `tests/unit/ac08-lookup.test.ts`, and `tests/e2e/ac16-catalog.spec.ts`.
- **AC-9 `[ci]`:** No personal information or secrets are introduced in files, output, or the deployed site. Use synthetic data only, and commit with the required noreply identity.

## 5. Test Ownership & Release Gate

- `@Code` writes and owns permanent unit tests for AC-1–AC-7 in `tests/unit/catalog-search-sql.test.ts`, run by `npm test`, and adds the corresponding row to `tests/README.md`.
- No new E2E test is required because this is an internal performance change with no intended UI change. `@Test` independently verifies the existing E2E suite in `tests/e2e/` and gives QA approval.
- **Guardrails:** Tenant and company isolation, deny-by-default authorization, integer quantities, and no new dependencies, per `DESIGN.md` and `AGENTS.md`.
- **Release gate:** Merge only after CI pass, `@Code Planner` review, and independent QA PASS from `@Test`. Delete this spec on merge.
- **Approval:** None beyond the merge gate; this is an additive index migration and a behaviour-preserving internal change, with no production deployment.
- **Retry cap:** 3 fix cycles, then escalate to `@Code Planner`.
