# Ship-to location pricing for cart and checkout review — implementation spec

- **Repository:** `tzpca/foundry`, base `main` = `615e5cfd466951cc7d040f0c9ad17e8f6e93ad62`
- **Suggested branch:** `fix/ship-to-location-pricing`
- **Requested by:** project-foundry
- **Intake Issue:** https://github.com/tzpca/foundry/issues/3
- **Status:** ready for Code

## 1. Goal, Scope & Non-Goals

**Goal:** Show the buyer, before commitment, the prices for the ship-to location that the order will use. With the demo seed, `buyer1` in `northline` with 1 EA of `SHARED-100` currently sees USD 9.05, but submitting to **Alpha Job Site** bills USD 8.25.

**Scope:** Select and apply a ship-to location in the web cart, checkout form, and checkout review, and in the `/v1` cart API. Show numeric line prices on the review page. Deliver as one small pre-M2 PR.

**Non-goals:**
- Changing pricing precedence, price lists, UOM rules, or the pricing and validation performed by `submitCheckout` for orders or RFQs.
- Catalog pricing, reworking quick-order preview, taxes, shipping charges, or previously placed orders. Quick-order preview already reads `carts.location_id` and automatically benefits from a saved selection.
- Locking prices or detecting price-list changes between review and submission; submission continues to resolve current prices.
- Database migrations, new dependencies, or the other pre-M2 fixes (#4, #5, #6).

## 2. Behavior, Copy & Assets

- **Cart (`/t/:slug/cart`):** Add a separate server-rendered form above the cart table with a labeled **Ship to** select and an **Update ship-to** submit button. List only the buyer's active company locations. Preselect the valid saved location. If none is saved, show a first option **Select a ship-to location** with an empty value so the buyer can choose any location, including the first. Submitting saves the location and redirects to the cart, which shows repriced unit prices, line totals, price-source labels, and subtotal.
- **Cart without a saved location:** Continue to show existing pricing without a location until the buyer selects one. Do not silently select a location.
- **Checkout (`GET /t/:slug/checkout`):** Preselect the saved location if valid; otherwise keep the current browser default (the first active location). Render the page's subtotal for the location that is initially selected, without saving it on GET. If there are no active locations, use pricing without a location. Changing the checkout dropdown does not require JavaScript: the buyer clicks **Review** to see the updated prices before committing.
- **Review (`POST /t/:slug/checkout/review`):** Use the `locationId` posted by the checkout form for both orders and RFQs. Save a valid location to the cart and show that location. Review table columns become **SKU**, **Qty**, **Unit price**, **Line total**. Format a priced unit price as `USD 8.25 · Contract price` using `formatMoney` and `priceSourceLabel`; format line totals with `formatMoney`. Unpriced lines show **Price on request** as the unit price and an empty line total. Keep **Subtotal: …**. The final hidden `locationId` must carry the same location that was reviewed.
- To change location after reviewing, the buyer returns to checkout or the cart and reviews again. No new copy beyond the labels above and existing error text is required. No new assets.
- Use native, labeled forms that work by keyboard and without JavaScript. The existing table wrapper must keep `/cart` usable at 390×844.

## 3. Technical Contract

### Files

| File | Change |
| --- | --- |
| `src/modules/ordering/cart.ts` | Add shared location validation and setting helpers; allow `viewCart` to price an explicit location. |
| `src/web/shop-pages.ts` | Add cart location form and route; apply locations to cart, checkout, and review; render review line prices. |
| `src/api/front-routes.ts` | Add the API route for setting the cart location, using the same helpers. |
| `openapi/openapi.yaml` | Document the new route. |
| `tests/unit/location-cart-pricing.test.ts` (new) | Unit/API regression tests by `@Code`. |
| `tests/e2e/location-cart-pricing.spec.ts` (new) | Browser regression tests by `@Test`. |
| `tests/README.md` | Each owner catalogs its new tests. Minimal catalog updates if existing tests must change. |

Leave `DESIGN.md`, database migrations, seed data, `src/modules/pricing/service.ts`, and `src/modules/ordering/orders.ts` unchanged. Do not add client-side JavaScript.

### Shared ordering behavior

The existing `carts.location_id` column and the cart response field `locationId` are reused. API and web requests use the existing camelCase name `locationId`.

- A location is valid only if it exists in the resolved tenant database, `location.company_id` equals the authenticated buyer's `company_id`, and `location.status === "active"`. Require a non-empty string before looking it up.
- Add a helper such as `setCartLocation(db, clock, user, locationId)`. Validate before writing. On success, update only the authenticated user's `carts.location_id` and `updated_at`. On failure, throw `400` `invalid_location` with message **Ship to must be an active location of your company.** and leave the location unchanged. Do not disclose the name or prices of a rejected location.
- Extend `viewCart` with an optional final argument, for example `{ locationId: string | null }`, used only by trusted server code after validation. When this override is supplied it determines both the returned `locationId` and pricing for that response, without writing the cart location. When omitted, use the stored location.
- For preview reads, if the stored location is no longer valid (for example, it became inactive), treat it as unset for pricing and for the returned `locationId`, without writing to the database. Submission's five-argument call remains compatible: it validates and stores its location before calling `viewCart`.
- New web route: `POST /t/:slug/cart/location`, form fields `_csrf` and `locationId`. Require the buyer role and CSRF, then save and redirect to `/t/:slug/cart`. Invalid input returns 400 through the existing page error handler. Return 400 for an empty cart-form value as well.

### API

- `PUT /v1/t/:slug/cart/location`
  - JSON body: `{ "locationId": "<id>" }`.
  - Require `rt.requireApiAuth(request, slug, rt.buyerOnly)` and `rt.requireCsrf(request, auth.csrf)`.
  - Save through the shared helper and return `200` with the existing cart representation from `viewCart`.
  - Missing, empty, non-string, inactive, unknown, other-company, and other-tenant locations return the same 400 `invalid_location` error envelope.
- Subsequent `GET /v1/t/:slug/cart` requests and existing cart-line mutation responses return the saved location and its prices. The same saved selection is shared between web and API for that user.
- Existing clients that never set a location keep their current behavior. Setting a location may create the user's cart through `getOrCreateCart`, as other cart operations do, and may be repeated idempotently.

### Web review edge cases

- Validate the posted review location independently; never use a previously saved location to price a review for a different posted location.
- Existing E2E coverage (`tests/e2e/ac18-ordering.spec.ts`) posts another company's location to review and expects final submission to reject it. Preserve that flow: if the review location is invalid, save nothing, show the existing error **Ship to must be an active location of your company.** with `role="alert"`, and render the review with pricing without a location. Keep submitting the posted location unchanged so final submission rejects it with 400 `invalid_location`. Never reveal another company's or tenant's location details.

### Invariants

- All pricing continues through `resolvePrice`: location contract, then company contract, then quantity break, then list price, using `clock.today()`. Money and quantities remain integers.
- Pre-commit preview is read-only with respect to cart lines and `submission_token`. It creates no order. Adding, updating, or removing lines preserves the selected location.
- `POST /v1/t/:slug/checkout/submit` and the web submit route keep requiring and using their explicit submitted `locationId`. Successful submission still clears cart lines and resets `carts.location_id` to null. Clearing a cart through the existing API keeps its current behavior toward the saved location.
- For the same buyer, cart contents, valid location, date, and price lists, every pre-commit line's `unitPriceMinor`, `lineTotalMinor`, `priceSource`, and `priceListId`, plus the currency and subtotal, equal the submitted order snapshot.

## 4. Acceptance Criteria

- **AC-1 `[unit]`:** On the demo seed, `buyer1`/`northline` adds 1 EA of `SHARED-100`. With no saved location, `GET /v1/t/northline/cart` returns unit price and subtotal 905. After `PUT /v1/t/northline/cart/location` with **Alpha Job Site**, both its response and a subsequent cart GET return that `locationId`, unit price, line total, and subtotal 825, source `contract`, and the location contract's price-list ID. Submitting the order to Alpha Job Site stores exactly those line values and total. Include a multi-line or quantity-greater-than-one check (for example 2 EA of `SHARED-100` plus a line without a location contract) proving per-line fallback and exact totals.
- **AC-2 `[unit]`:** Switching the API cart from Alpha Job Site to **Alpha Branch** returns USD 9.05 for 1 EA of `SHARED-100`, matching an order submitted to Alpha Branch. Changing a cart line's quantity preserves the selected location and reprices it. Selecting a location does not change cart lines or the submission token. Successful submission resets the saved location.
- **AC-3 `[unit]`:** The new API route returns 400 `invalid_location` for missing, empty, non-string, unknown, inactive, another company's, and another tenant's locations, and does not change the saved location or lines. Anonymous callers get 401, non-buyers get 403, a session from another tenant gets 401, and a missing or incorrect CSRF token gets 403, all without changing the selection. If a saved location subsequently becomes inactive, reading the cart falls back to pricing without a location.
- **AC-4 `[unit]`:** Web routes, exercised through server requests: the cart location form saves Alpha Job Site and the cart, checkout, and review pages show USD 8.25; reviewing Alpha Branch instead saves and shows USD 9.05; web submission of the reviewed location creates an order with the same total. The cart location route rejects invalid locations with 400 and missing CSRF with 403 without changing the cart. An invalid review location does not overwrite a previously saved location, does not reveal foreign location details, and cannot be submitted.
- **AC-5 `[e2e]`:** In Playwright, sign in as `buyer1` on `northline`, clear the cart, and add 1 EA of `SHARED-100`. On the cart, select **Alpha Job Site** and click **Update ship-to**; the cart shows USD 8.25. Open checkout and verify Alpha Job Site is preselected. Review **Alpha Branch** and verify the review shows USD 9.05. Return to checkout, review **Alpha Job Site**, and verify before submission that the review shows USD 8.25 as the unit price, line total, and subtotal. Place the order and verify the resulting order page and API order lines and total equal USD 8.25 for Alpha Job Site.
- **AC-6 `[ci]`:** Build, all unit tests, and all E2E tests pass, including the existing invalid-location checkout flow, OpenAPI route consistency, and cart accessibility/mobile checks. The OpenAPI document describes the new route.
- **AC-7 `[ci]`:** No personal information or secrets are introduced in files, output, or the deployed site. Use synthetic data only, and commit with the required noreply identity.

## 5. Test Ownership & Release Gate

- `@Code` writes and owns `tests/unit/location-cart-pricing.test.ts` (AC-1–AC-4), run by `npm test`.
- `@Test` writes and owns `tests/e2e/location-cart-pricing.spec.ts` (AC-5), run by `npm run test:e2e`, using the existing runtime password helpers.
- Each owner updates the corresponding rows in `tests/README.md` in the same PR. Preserve existing tests; reset the buyer's cart location in test setup when a previous test could have left one saved.
- **Guardrails:** Tenant and company isolation, deny-by-default authorization, CSRF protection, integer money, and accessible server-rendered UI per `DESIGN.md` and `AGENTS.md`.
- **Release gate:** Merge only after CI pass, `@Code Planner` review, and independent QA PASS from `@Test`. Delete this spec on merge.
- **Approval:** None beyond the merge gate; this is an additive preview and pricing-display fix, with no change to how submitted orders are billed and no production deployment.
- **Retry cap:** 3 fix cycles, then escalate to `@Code Planner`.
