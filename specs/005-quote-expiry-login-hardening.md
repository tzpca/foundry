# Enforce quote expiry and harden login — implementation spec

- **Repository:** `tzpca/foundry`, base `main` = `967bd478f6954b8caab1b4c2010c3439faf1edac`
- **Suggested branch:** `fix/quote-expiry-login-hardening`
- **Requested by:** project-foundry
- **Intake Issue:** https://github.com/tzpca/foundry/issues/6
- **Status:** ready for Code

## 1. Goal & Non-Goals

**Goal**

Prevent buyers from accepting expired quotes, and harden sign-in so that one
client cannot lock a known account out for other clients, password hashing does
not block the Node event loop, and unknown-email logins perform the same
cryptographic work as known-email logins.

**Scope**

One small pre-M2 PR covering buyer quote responses and sign-in through both the
`/v1` API and the server-rendered web routes, plus password creation and reset,
which share the same hashing function.

**Non-goals**

- Schema changes, migrations, rewriting existing orders or password hashes, or
  requiring users to reset passwords.
- Requoting, extending quotes, automatic expiry jobs, or new UI controls.
- Changing the staff/admin generic status-transition endpoint.
- Trusted reverse-proxy support, persistent or distributed rate limiting, MFA,
  CAPTCHA, or new dependencies.
- New billing, ordering, or account flows.

## 2. Behavior, Copy & Assets

| Case | Response |
| --- | --- |
| Accept an expired quote | HTTP `400`, code `quote_expired`, message `This quote has expired and can no longer be accepted.` |
| Accept a quote whose stored validity is unreadable | HTTP `400`, code `invalid_quote_valid_until`, message `This quote has an invalid validity date and cannot be accepted.` |
| Issue a quote with an invalid validity value | HTTP `400`, code `invalid_quote_valid_until`, message `Quote validity must be a YYYY-MM-DD date or an ISO 8601 timestamp with a time zone.` |
| Failed sign-in (unknown email, wrong password, disabled user, inactive company) | Existing HTTP `401`, `invalid_credentials`, `Email or password is incorrect.` |
| Throttled sign-in | Existing HTTP `429`, `too_many_attempts`, `Too many sign-in attempts. Try again later.` |

API errors keep the existing `{ "error": { "code": ..., "message": ... } }`
envelope. Web quote errors and web sign-in errors keep their existing rendering.
No new assets or UI changes.

## 3. Technical Contract

### Files allowed to change

| File | Change |
| --- | --- |
| `src/modules/ordering/orders.ts` | Validate quote validity and enforce expiry on acceptance. |
| `src/crypto.ts` | Use asynchronous scrypt; add dummy verification. |
| `src/modules/auth/throttle.ts` | Add client-IP limits and in-flight reservations. |
| `src/modules/auth/service.ts` | Use the new throttle, dummy verification, and post-verification recheck. |
| `src/api/front-routes.ts` | Pass the client IP to API sign-in. |
| `src/web/shop-pages.ts` | Pass the client IP to web sign-in. |
| `openapi/openapi.yaml` | Document the quote validity format and new error responses. |
| `tests/unit/quote-expiry-login-hardening.test.ts` | New permanent unit and API regression tests. |
| Other `tests/unit/` files | Only if needed to adapt callers; do not weaken existing assertions. |
| `tests/README.md` | Catalog the new tests. |

**Files that must stay unchanged:** `DESIGN.md`, `index.html`,
`.github/workflows/ci.yml`, `src/db/`, `seed/`, `package.json`,
`package-lock.json`.

### 3.1 Quote expiry

`orders.quote_valid_until` is optional `TEXT`. Use only the injected `Clock`,
never the host time zone.

- **No expiry:** `NULL` (omitted or explicitly `null` when quoting) means the
  quote can be accepted at any time, as before. The admin web quoting form does
  not send a validity value and continues to create quotes without expiry.
- **Business date:** a date `YYYY-MM-DD` is inclusive. The buyer can accept
  through `23:59:59.999` UTC on that day. It is expired when
  `clock.today()` is later than that date. This matches the inclusive end dates
  of price lists.
- **Timestamp:** an ISO 8601 timestamp
  `YYYY-MM-DDTHH:mm:ss[.sss]Z` or the same with a numeric offset `±HH:mm`
  (fractional seconds are optional, 1 to 3 digits). Compare instants, not
  strings. It is expired when `clock.now()` is later than that instant; at the
  exact instant it can still be accepted. A timestamp without a time zone is
  invalid.
- Reject impossible calendar dates and times (for example `2027-02-30` or
  `24:00:00`) rather than normalizing them. Do not rely on permissive
  `Date.parse` alone.

In `quoteRfq`, validate a supplied non-null `quoteValidUntil` before any write.
Store valid values unchanged. Invalid values, including an empty string or a
non-string, return the `400` `invalid_quote_valid_until` error and leave the RFQ
unchanged.

In `respondToQuote`, run the response inside `db.transaction`:

1. Preserve existing visibility checks (`404` for an unknown order or another
   company's order) and existing transition checks (`409` unless the record is a
   quoted RFQ). They run before any expiry check.
2. If the decision is `accept` and `quote_valid_until` is not `NULL`, read the
   clock and reject expired or invalid stored values with the errors above,
   before any write. Legacy invalid values fail closed.
3. Otherwise perform the existing update and write the status event.

A rejected acceptance must not change `orders` (including status, `updated_at`,
and `version`), `order_lines`, `order_status_events`, or `audit_events`. Both the
API route `POST /v1/t/:slug/orders/:orderId/quote-response` and the web route
`POST /t/:slug/orders/:orderId/quote-response` call `respondToQuote`, so neither
route needs its own check.

Declining remains allowed for expired quotes and quotes with invalid stored
validity. Previously accepted quotes stay accepted.

### 3.2 Asynchronous password hashing

In `src/crypto.ts`, replace both `scryptSync` calls with a promise wrapper around
asynchronous `scrypt` from `node:crypto`. Keep the public signatures
`hashPassword(password)` and `verifyPassword(password, hash, salt)`.

Preserve all stored formats and parameters: 16 random bytes encoded as a hex
salt string, the hex salt string itself as the scrypt salt input, key length 64,
`N = 16384`, `r = 8`, `p = 1`, and a hex-encoded derived key. Verify with
`timingSafeEqual`; a stored hash of the wrong length still performs the
derivation and then returns `false`. Scrypt errors must reject the promise and
must never authenticate the user. Existing hashes created synchronously must
continue to verify. User creation, provisioning, password reset, and seeding
inherit this change by awaiting the existing functions.

### 3.3 Unknown-email sign-in

Export a dummy verification function from `src/crypto.ts`, for example
`verifyDummyPassword(password): Promise<false>`. It derives a key from the
supplied password with exactly the same asynchronous scrypt parameters, using a
dummy salt and dummy hash generated once per process with `randomBytes` (generate
the bytes directly; do not run an extra scrypt), and compares them with
`timingSafeEqual`. It always returns `false` and never creates a user or session.

Every login admitted by the throttle performs exactly one scrypt derivation:

- Unknown email: await the dummy verification, then fail with the generic error.
- Known email: await normal verification, including when the user is disabled or
  the buyer's company is inactive. Preserve the existing rejections for those
  cases.
- A throttled login returns `429` before any hashing, whether or not the email
  exists.

Because verification is now asynchronous, re-read the user by id after a
successful verification, synchronously immediately before creating the session.
If the user no longer exists, the password hash or salt changed, the user is not
active, or the buyer's company is not active, fail with the generic `401` and do
not create a session.

### 3.4 Login throttling

Add a required `clientIp` argument to `login`. Both
`POST /v1/t/:slug/auth/login` and `POST /t/:slug/login` pass `request.ip`.
Both routes share the existing single in-memory `LoginThrottle`.

**Client IP source.** Fastify does not enable `trustProxy`; keep it disabled.
`request.ip` is then the TCP socket address. Ignore `X-Forwarded-For`,
`Forwarded`, `X-Real-IP`, and any client-supplied body field claiming an IP.
Normalize: map IPv4-mapped IPv6 addresses (such as `::ffff:192.0.2.1`) to the
IPv4 address, and canonicalize other IP addresses so equivalent representations
share a bucket. For IPv6, group addresses by their /64 prefix so rotating
addresses within one subscriber prefix does not create new buckets. If the IP is
missing, use one shared fallback value `"unknown"`; never skip throttling.
Build keys unambiguously, for example with `JSON.stringify`. Keep IP counters
in memory only; do not persist or log them.

As a consequence, if a deployment later places all traffic behind a reverse
proxy, those clients will share the proxy's address until explicit trusted-proxy
support is designed separately.

**Limits.** Each uses a sliding 15-minute window, as now
(`nowMs - ts < 900000`):

| Bucket | Key | Failed attempts |
| --- | --- | --- |
| Per account and client | tenant slug + normalized email + normalized client IP | 10 |
| Per client, across accounts | tenant slug + normalized client IP | 50 |

There is no bucket keyed only by tenant + email. Failures from one IP therefore
cannot block the same account for a different IP.

**Flow.**

1. Normalize the email with `normalizeEmail`.
2. Synchronously check both buckets. If recorded recent failures plus in-flight
   attempts reach either limit, return `429`. Do not record a blocked request as
   a failure and do not extend the window.
3. Otherwise reserve one in-flight attempt in both buckets before the first
   `await`, so parallel requests cannot exceed the limits.
4. On a credential failure, record one failure in each bucket, using the clock
   time when the failure is recorded.
5. On success, clear only the matching per-account-and-client bucket. Do not
   clear that account's buckets for other IPs or other tenants, and do not clear
   the per-client bucket, so signing in to one account cannot reset the
   cross-account limit.
6. Release the in-flight reservation in `finally`, including when hashing throws.
   An unexpected hashing error does not count as a credential failure.

Apply identical throttling to known and unknown emails.

## 4. Acceptance Criteria

- **AC-1 `[unit]`:** An expired quote cannot be accepted through
  `POST /v1/t/:slug/orders/:orderId/quote-response`: the API returns `400`
  `quote_expired`, and the web route returns `400` with the same message. The
  order, its lines, status events, and audit events are unchanged. A buyer can
  accept a quote whose validity is in the future, and a quote with no validity
  value.
- **AC-2 `[unit]`:** Boundary and compatibility cases, using a controllable
  clock: a date-only quote remains acceptable at `2027-01-31T23:59:59.999Z` for
  `2027-01-31` and is expired at `2027-02-01T00:00:00.000Z`; a timestamp quote
  is acceptable at its exact instant and expired 1 ms later, including timestamps
  with a numeric offset. A stored invalid validity value rejects acceptance with
  `400` `invalid_quote_valid_until` without mutation. Quoting with an invalid
  validity value (for example `not-a-date`, `2027-02-30`, or a timestamp without
  a time zone) returns the same error code and leaves the RFQ `submitted` and
  unchanged.
- **AC-3 `[unit]`:** A buyer can still decline an expired quote. A buyer from
  another company still gets `404` for an expired quote, and quoting, accepting,
  or declining another status still returns the existing errors.
- **AC-4 `[unit]`:** `hashPassword` and `verifyPassword` allow the event loop to
  run other callbacks before they resolve, verified deterministically without
  timing thresholds. Hashing produces a different 32-hex-character salt for two
  hashes of the same password and a 128-hex-character hash. A pre-existing hash
  generated with `scryptSync` and the original parameters verifies; the correct
  password returns `true`, and a wrong password or wrong-length stored hash
  returns `false`. After a password reset, only the new password signs in.
- **AC-5 `[unit]`:** Signing in with an unknown email returns `401`
  `invalid_credentials` on the API and `401` with the generic message on the web,
  creates no session or session cookie, and records a failed attempt. Web and API
  responses match those for a wrong password on a known account. Deterministic
  instrumentation (for example instrumenting `node:crypto` scrypt in a test
  subprocess) confirms exactly one asynchronous scrypt derivation with the same
  cost parameters for an unknown email, a wrong password, and a disabled user;
  a throttled request performs none. Do not assert wall-clock timing equality.
- **AC-6 `[unit]`:** Ten failed sign-ins for one tenant, email, and client IP
  make the eleventh attempt, even with the correct password, return `429`
  `too_many_attempts`. This holds across mixed API and web requests and email
  case or whitespace variants, and for unknown emails. Changing
  `X-Forwarded-For`, `Forwarded`, or `X-Real-IP` does not reset or evade the
  limit. After 15 minutes the same client can sign in again.
- **AC-7 `[unit]`:** After client IP A is blocked for an account, client IP B
  signs in to that same account successfully with the correct password (use
  Fastify `inject` with `remoteAddress` and documentation addresses such as
  `192.0.2.1`). IP B's successful sign-in does not unblock IP A. A successful
  sign-in clears earlier failures only for that tenant, email, and IP. Failures in
  one tenant do not block another tenant.
- **AC-8 `[unit]`:** Fifty failed sign-ins from one client IP across different
  emails in one tenant make the next sign-in from that IP in that tenant return
  `429`; another IP is unaffected. A successful sign-in from that IP before the
  limit does not reset this counter.
- **AC-9 `[unit]`:** Among more than ten concurrent failed sign-ins for the same
  tenant, email, and IP, exactly ten return `401` and the rest return `429`.
  Starting a correct-password login and resetting that user's password or
  disabling the user before verification finishes creates no session and returns
  `401`.
- **AC-10 `[ci]`:** `npm run build`, `npm test`, and `npm run test:e2e` pass in
  GitHub Actions.
- **AC-11 `[ci]`:** No personal information or secrets are introduced in files,
  output, or the deployed site. Use synthetic data only, and commit with the
  required noreply identity.

## 5. Test Ownership & Release Gate

- `@Code` writes and owns permanent unit and API regression tests for
  AC-1–AC-9 in `tests/unit/quote-expiry-login-hardening.test.ts`, run by
  `npm test`, and updates `tests/README.md`. Generate new test passwords at
  runtime or use the existing test helper.
- No new E2E criterion or E2E test is required, because both the API and web
  routes are covered through Fastify `inject`. `@Test` independently verifies
  the change and runs the existing tests in `tests/e2e/`, updating
  `tests/README.md` if it changes any E2E test.
- **Guardrails:** Tenant isolation, deny-by-default authorization, generic
  authentication failures, and no new dependencies, per `DESIGN.md` and
  `AGENTS.md`. This hardens existing D-004 and D-007 behavior and requires no
  `DESIGN.md` change.
- **Release gate:** Merge only after CI pass, `@Code Planner` review, and
  independent QA PASS from `@Test`. The implementation PR should reference
  `Closes #6`. Delete this spec on merge.
- **Approval:** This is a security-sensitive change. Per `AGENTS.md`, release
  requires the Owner's approval through the Project Manager.
- **Retry cap:** 3 fix cycles, then escalate to `@Code Planner`.
