import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { hashPassword, verifyDummyPassword, verifyPassword } from "../../src/crypto.js";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import type { SqliteDb } from "../../src/db/sqlite.js";
import { AppError } from "../../src/errors.js";
import { login, setUserStatus } from "../../src/modules/auth/service.js";
import { LoginThrottle } from "../../src/modules/auth/throttle.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, seedDemo, startApp, tempDir, TEST_PASSWORD } from "./helpers.js";

const EXPIRED_MESSAGE = "This quote has expired and can no longer be accepted.";
const INVALID_STORED_MESSAGE = "This quote has an invalid validity date and cannot be accepted.";
const GENERIC_AUTH = "Email or password is incorrect.";
const THROTTLED = "Too many sign-in attempts. Try again later.";
const IP_A = "192.0.2.1";
const IP_B = "192.0.2.2";
const IP_C = "198.51.100.10";

type Session = { cookie: string; csrf: string };

function openTenant(dir: string, slug: string): SqliteDb {
  const platform = openPlatformDb(dir);
  const tenant = getTenantBySlug(platform, slug)!;
  platform.close();
  return migrateTenantDb(dir, tenant.id);
}

function snapshotOrder(db: SqliteDb, orderId: string) {
  return {
    order: db.get("SELECT * FROM orders WHERE id = ?", [orderId]),
    lines: db.all("SELECT * FROM order_lines WHERE order_id = ? ORDER BY id", [orderId]),
    events: db.all("SELECT * FROM order_status_events WHERE order_id = ? ORDER BY id", [orderId]),
    audit: db.all("SELECT * FROM audit_events ORDER BY id"),
  };
}

function buyerFixture(db: SqliteDb) {
  const location = db.get<{ id: string }>(
    "SELECT id FROM company_locations WHERE code = 'BR1' AND company_id = (SELECT company_id FROM users WHERE email = 'buyer1@northline.example.com')",
  )!;
  const sku = db.get<{ id: string }>("SELECT id FROM skus WHERE sku = 'SHARED-100'")!;
  return { locationId: location.id, skuId: sku.id };
}

async function createSubmittedRfq(
  app: Awaited<ReturnType<typeof startApp>>,
  buyer: Session,
  skuId: string,
  locationId: string,
) {
  const added = await app.inject({
    method: "POST",
    url: "/v1/t/northline/cart/lines",
    headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
    payload: { skuId, uomCode: "EA", qty: "1" },
  });
  assert.equal(added.statusCode, 200);
  const cart = await app.inject({ method: "GET", url: "/v1/t/northline/cart", headers: { cookie: buyer.cookie } });
  const token = (cart.json() as { submissionToken: string }).submissionToken;
  const submitted = await app.inject({
    method: "POST",
    url: "/v1/t/northline/checkout/submit",
    headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
    payload: { kind: "rfq", locationId, submissionToken: token },
  });
  assert.equal(submitted.statusCode, 200);
  return submitted.json() as { id: string; status: string; lines: { id: string }[] };
}

async function quoteRfq(
  app: Awaited<ReturnType<typeof startApp>>,
  staff: Session,
  rfq: { id: string; lines: { id: string }[] },
  quoteValidUntil?: unknown,
) {
  return app.inject({
    method: "POST",
    url: `/v1/t/northline/orders/${rfq.id}/quote`,
    headers: { cookie: staff.cookie, "x-csrf-token": staff.csrf },
    payload: {
      lines: [{ lineId: rfq.lines[0]!.id, quotedUnitPriceMinor: 850 }],
      quoteValidUntil,
      quoteNote: "Quoted",
    },
  });
}

async function apiLoginFrom(
  app: Awaited<ReturnType<typeof startApp>>,
  email: string,
  remoteAddress: string,
  password = TEST_PASSWORD,
) {
  return app.inject({
    method: "POST",
    url: "/v1/t/northline/auth/login",
    remoteAddress,
    payload: { email, password },
  });
}

async function webLoginFrom(
  app: Awaited<ReturnType<typeof startApp>>,
  email: string,
  remoteAddress: string,
  password = TEST_PASSWORD,
  extraHeaders: Record<string, string> = {},
) {
  return app.inject({
    method: "POST",
    url: "/t/northline/login",
    remoteAddress,
    headers: { "content-type": "application/x-www-form-urlencoded", ...extraHeaders },
    payload: new URLSearchParams({ email, password }).toString(),
  });
}

function runtimePassword(): string {
  return `Np${randomBytes(8).toString("hex")}Z9`;
}

describe("quote expiry and login hardening", () => {
  it("AC-1: rejects expired quote acceptance on API and web without mutation, and still accepts valid quotes", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const now = new Date("2027-01-15T12:00:00.000Z");
    const app = await startApp(dir, () => now);
    const db = openTenant(dir, "northline");
    try {
      const staff = await apiLogin(app, "northline", "staff@northline.example.com");
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const { skuId, locationId } = buyerFixture(db);

      const expiredRfq = await createSubmittedRfq(app, buyer, skuId, locationId);
      const expiredQuote = await quoteRfq(app, staff, expiredRfq, "2027-01-10");
      assert.equal(expiredQuote.statusCode, 200);
      const before = snapshotOrder(db, expiredRfq.id);

      const apiExpired = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${expiredRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(apiExpired.statusCode, 400);
      assert.deepEqual(apiExpired.json(), { error: { code: "quote_expired", message: EXPIRED_MESSAGE } });

      const webExpired = await app.inject({
        method: "POST",
        url: `/t/northline/orders/${expiredRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({ decision: "accept", _csrf: buyer.csrf }).toString(),
      });
      assert.equal(webExpired.statusCode, 400);
      assert.equal(webExpired.body, EXPIRED_MESSAGE);
      assert.deepEqual(snapshotOrder(db, expiredRfq.id), before);

      const futureRfq = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, futureRfq, "2027-01-20")).statusCode, 200);
      const futureAccept = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${futureRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(futureAccept.statusCode, 200);
      assert.equal((futureAccept.json() as { status: string }).status, "accepted");

      const openRfq = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, openRfq)).statusCode, 200);
      const openAccept = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${openRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(openAccept.statusCode, 200);
      assert.equal((openAccept.json() as { status: string }).status, "accepted");
    } finally {
      db.close();
      await app.close();
      cleanup(dir);
    }
  });

  it("AC-2: enforces date and timestamp boundaries, stored invalid validity, and invalid quote writes", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    let now = new Date("2027-01-31T23:59:59.999Z");
    const app = await startApp(dir, () => now);
    const db = openTenant(dir, "northline");
    try {
      const staff = await apiLogin(app, "northline", "staff@northline.example.com");
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const { skuId, locationId } = buyerFixture(db);

      const dateRfq = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, dateRfq, "2027-01-31")).statusCode, 200);
      const dateAccept = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${dateRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(dateAccept.statusCode, 200);

      now = new Date("2027-01-31T12:00:00.000Z");
      const dateExpiredRfq = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, dateExpiredRfq, "2027-01-31")).statusCode, 200);
      now = new Date("2027-02-01T00:00:00.000Z");
      const dateExpired = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${dateExpiredRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(dateExpired.statusCode, 400);
      assert.equal((dateExpired.json() as { error: { code: string } }).error.code, "quote_expired");

      now = new Date("2027-01-15T12:00:00.000Z");
      const tsRfq = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, tsRfq, "2027-01-15T12:00:00.000Z")).statusCode, 200);
      const tsExact = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${tsRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(tsExact.statusCode, 200);

      const tsLateRfq = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, tsLateRfq, "2027-01-15T12:00:00Z")).statusCode, 200);
      now = new Date("2027-01-15T12:00:00.001Z");
      const tsLate = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${tsLateRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(tsLate.statusCode, 400);
      assert.equal((tsLate.json() as { error: { code: string } }).error.code, "quote_expired");

      now = new Date("2027-01-15T12:00:00.000Z");
      const offsetRfq = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, offsetRfq, "2027-01-15T13:00:00+01:00")).statusCode, 200);
      const offsetExact = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${offsetRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(offsetExact.statusCode, 200);

      const offsetLateRfq = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, offsetLateRfq, "2027-01-15T07:00:00-05:00")).statusCode, 200);
      now = new Date("2027-01-15T12:00:00.001Z");
      const offsetLate = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${offsetLateRfq.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(offsetLate.statusCode, 400);

      now = new Date("2027-01-15T12:00:00.000Z");
      const invalidStored = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, invalidStored, "2027-01-20")).statusCode, 200);
      db.run("UPDATE orders SET quote_valid_until = ? WHERE id = ?", ["not-a-date", invalidStored.id]);
      const beforeInvalid = snapshotOrder(db, invalidStored.id);
      const storedReject = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${invalidStored.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(storedReject.statusCode, 400);
      assert.deepEqual(storedReject.json(), {
        error: { code: "invalid_quote_valid_until", message: INVALID_STORED_MESSAGE },
      });
      assert.deepEqual(snapshotOrder(db, invalidStored.id), beforeInvalid);

      for (const invalid of ["not-a-date", "2027-02-30", "2027-01-15T12:00:00"]) {
        const rfq = await createSubmittedRfq(app, buyer, skuId, locationId);
        const before = snapshotOrder(db, rfq.id);
        const rejected = await quoteRfq(app, staff, rfq, invalid);
        assert.equal(rejected.statusCode, 400);
        assert.equal((rejected.json() as { error: { code: string } }).error.code, "invalid_quote_valid_until");
        const after = snapshotOrder(db, rfq.id);
        assert.equal((after.order as { status: string }).status, "submitted");
        assert.deepEqual(after, before);
      }
    } finally {
      db.close();
      await app.close();
      cleanup(dir);
    }
  });

  it("AC-3: allows declining expired quotes and preserves visibility and transition errors", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const now = new Date("2027-01-15T12:00:00.000Z");
    const app = await startApp(dir, () => now);
    const db = openTenant(dir, "northline");
    try {
      const staff = await apiLogin(app, "northline", "staff@northline.example.com");
      const buyer = await apiLogin(app, "northline", "buyer1@northline.example.com");
      const other = await apiLogin(app, "northline", "buyer3@northline.example.com");
      const { skuId, locationId } = buyerFixture(db);

      const expired = await createSubmittedRfq(app, buyer, skuId, locationId);
      assert.equal((await quoteRfq(app, staff, expired, "2027-01-01")).statusCode, 200);

      const stolen = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${expired.id}/quote-response`,
        headers: { cookie: other.cookie, "x-csrf-token": other.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(stolen.statusCode, 404);

      const declined = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${expired.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "decline" },
      });
      assert.equal(declined.statusCode, 200);
      assert.equal((declined.json() as { status: string }).status, "declined");

      const submitted = await createSubmittedRfq(app, buyer, skuId, locationId);
      const quoteAgain = await quoteRfq(app, staff, expired, "2027-02-01");
      assert.equal(quoteAgain.statusCode, 409);
      const acceptSubmitted = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${submitted.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "accept" },
      });
      assert.equal(acceptSubmitted.statusCode, 409);
      const declineSubmitted = await app.inject({
        method: "POST",
        url: `/v1/t/northline/orders/${submitted.id}/quote-response`,
        headers: { cookie: buyer.cookie, "x-csrf-token": buyer.csrf },
        payload: { decision: "decline" },
      });
      assert.equal(declineSubmitted.statusCode, 409);
    } finally {
      db.close();
      await app.close();
      cleanup(dir);
    }
  });

  it("AC-4: hashes asynchronously, keeps stored formats, verifies legacy hashes, and applies password resets", async () => {
    const password = TEST_PASSWORD;
    let hashed = false;
    const pendingHash = hashPassword(password).then((value) => {
      hashed = true;
      return value;
    });
    let gateOpen = false;
    const gate = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        gateOpen = true;
        resolve();
      });
    });
    await gate;
    assert.equal(gateOpen, true);
    assert.equal(hashed, false);
    const first = await pendingHash;
    const second = await hashPassword(password);
    assert.match(first.salt, /^[0-9a-f]{32}$/);
    assert.match(second.salt, /^[0-9a-f]{32}$/);
    assert.notEqual(first.salt, second.salt);
    assert.match(first.hash, /^[0-9a-f]{128}$/);
    assert.match(second.hash, /^[0-9a-f]{128}$/);

    let verified = false;
    const pendingVerify = verifyPassword(password, first.hash, first.salt).then((value) => {
      verified = true;
      return value;
    });
    let verifyGate = false;
    await new Promise<void>((resolve) => {
      queueMicrotask(() => {
        verifyGate = true;
        resolve();
      });
    });
    assert.equal(verifyGate, true);
    assert.equal(verified, false);
    assert.equal(await pendingVerify, true);

    const legacySalt = randomBytes(16).toString("hex");
    const legacyHash = scryptSync(password, legacySalt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
    assert.equal(await verifyPassword(password, legacyHash, legacySalt), true);
    assert.equal(await verifyPassword("wrong-password", legacyHash, legacySalt), false);
    assert.equal(await verifyPassword(password, legacyHash.slice(0, 32), legacySalt), false);
    assert.equal(await verifyDummyPassword(password), false);

    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    const db = openTenant(dir, "northline");
    try {
      const admin = await apiLogin(app, "northline", "admin@northline.example.com");
      const user = db.get<{ id: string }>("SELECT id FROM users WHERE email = ?", ["buyer2@northline.example.com"])!;
      const nextPassword = runtimePassword();
      const reset = await app.inject({
        method: "PATCH",
        url: `/v1/t/northline/admin/users/${user.id}`,
        headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
        payload: { password: nextPassword },
      });
      assert.equal(reset.statusCode, 200);
      const oldLogin = await apiLoginFrom(app, "buyer2@northline.example.com", IP_A, password);
      assert.equal(oldLogin.statusCode, 401);
      const newLogin = await apiLoginFrom(app, "buyer2@northline.example.com", IP_A, nextPassword);
      assert.equal(newLogin.statusCode, 200);
    } finally {
      db.close();
      await app.close();
      cleanup(dir);
    }
  });

  it("AC-5: unknown-email sign-in matches wrong-password failures and performs one dummy scrypt", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    const db = openTenant(dir, "northline");
    try {
      const sessionsBefore = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions")?.n ?? 0);
      const unknownApi = await apiLoginFrom(app, "nobody@northline.example.com", IP_A);
      const wrongApi = await apiLoginFrom(app, "buyer1@northline.example.com", IP_B, "wrong-password-xx");
      assert.equal(unknownApi.statusCode, 401);
      assert.equal(wrongApi.statusCode, 401);
      assert.deepEqual(unknownApi.json(), wrongApi.json());
      assert.equal((unknownApi.json() as { error: { message: string } }).error.message, GENERIC_AUTH);
      assert.equal(unknownApi.headers["set-cookie"], undefined);

      const unknownWeb = await webLoginFrom(app, "nobody@northline.example.com", IP_C);
      const wrongWeb = await webLoginFrom(app, "buyer1@northline.example.com", "203.0.113.10", "wrong-password-xx");
      assert.equal(unknownWeb.statusCode, 401);
      assert.equal(wrongWeb.statusCode, 401);
      assert.match(unknownWeb.body, new RegExp(GENERIC_AUTH));
      assert.equal(unknownWeb.body.includes(GENERIC_AUTH), wrongWeb.body.includes(GENERIC_AUTH));
      assert.equal(unknownWeb.headers["set-cookie"], undefined);
      const sessionsAfter = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions")?.n ?? 0);
      assert.equal(sessionsAfter, sessionsBefore);

      for (let i = 0; i < 9; i += 1) {
        const fail = await apiLoginFrom(app, "nobody@northline.example.com", IP_A);
        assert.equal(fail.statusCode, 401);
      }
      const eleventh = await apiLoginFrom(app, "nobody@northline.example.com", IP_A);
      assert.equal(eleventh.statusCode, 429);
    } finally {
      db.close();
      await app.close();
      cleanup(dir);
    }

    const probeDir = mkdtempSync(join(tmpdir(), "foundry-scrypt-"));
    const patchPath = join(probeDir, "patch-scrypt.cjs");
    const childPath = join(probeDir, "probe.mts");
    writeFileSync(
      patchPath,
      `const crypto = require("node:crypto");
const orig = crypto.scrypt.bind(crypto);
globalThis.__scryptCalls = [];
crypto.scrypt = function(password, salt, keylen, options, callback) {
  const opts = typeof options === "object" && options ? options : {};
  globalThis.__scryptCalls.push({ keylen, N: opts.N, r: opts.r, p: opts.p });
  if (typeof options === "function") return orig(password, salt, keylen, options);
  return orig(password, salt, keylen, options, callback);
};
`,
    );
    writeFileSync(
      childPath,
      `import { migrateTenantDb, openPlatformDb } from ${JSON.stringify(join(process.cwd(), "src/db/migrate.ts"))};
import { getTenantBySlug } from ${JSON.stringify(join(process.cwd(), "src/platform/registry.ts"))};
import { apiLogin, seedDemo, startApp, tempDir, cleanup, TEST_PASSWORD } from ${JSON.stringify(join(process.cwd(), "tests/unit/helpers.ts"))};

const calls = () => (globalThis as { __scryptCalls: { keylen: number; N: number; r: number; p: number }[] }).__scryptCalls;

function snapshot() {
  return calls().map((call) => ({ ...call }));
}

function assertOne(before: number) {
  const added = calls().slice(before);
  if (added.length !== 1) throw new Error("expected one scrypt, got " + added.length);
  const call = added[0]!;
  if (call.keylen !== 64 || call.N !== 16384 || call.r !== 8 || call.p !== 1) {
    throw new Error("unexpected scrypt params " + JSON.stringify(call));
  }
}

const dir = tempDir();
await seedDemo(dir);
const app = await startApp(dir);
try {
  let before = calls().length;
  const unknown = await app.inject({ method: "POST", url: "/v1/t/northline/auth/login", payload: { email: "nobody@northline.example.com", password: TEST_PASSWORD } });
  if (unknown.statusCode !== 401) throw new Error("unknown email status " + unknown.statusCode);
  assertOne(before);

  before = calls().length;
  const wrong = await app.inject({ method: "POST", url: "/v1/t/northline/auth/login", payload: { email: "buyer1@northline.example.com", password: "wrong-password-xx" } });
  if (wrong.statusCode !== 401) throw new Error("wrong password status " + wrong.statusCode);
  assertOne(before);

  const admin = await apiLogin(app, "northline", "admin@northline.example.com");
  const platform = openPlatformDb(dir);
  const tenant = getTenantBySlug(platform, "northline")!;
  platform.close();
  const db = migrateTenantDb(dir, tenant.id);
  const user = db.get<{ id: string }>("SELECT id FROM users WHERE email = ?", ["staff@northline.example.com"])!;
  db.close();
  const disabled = await app.inject({
    method: "PATCH",
    url: "/v1/t/northline/admin/users/" + user.id,
    headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
    payload: { status: "disabled" },
  });
  if (disabled.statusCode !== 200) throw new Error("disable failed");

  before = calls().length;
  const disabledLogin = await app.inject({ method: "POST", url: "/v1/t/northline/auth/login", payload: { email: "staff@northline.example.com", password: TEST_PASSWORD } });
  if (disabledLogin.statusCode !== 401) throw new Error("disabled status " + disabledLogin.statusCode);
  assertOne(before);

  for (let i = 0; i < 10; i += 1) {
    const fail = await app.inject({ method: "POST", url: "/v1/t/northline/auth/login", payload: { email: "buyer2@northline.example.com", password: "wrong-password-xx" } });
    if (fail.statusCode !== 401) throw new Error("setup throttle " + fail.statusCode);
  }
  before = calls().length;
  const throttled = await app.inject({ method: "POST", url: "/v1/t/northline/auth/login", payload: { email: "buyer2@northline.example.com", password: TEST_PASSWORD } });
  if (throttled.statusCode !== 429) throw new Error("throttled status " + throttled.statusCode);
  if (calls().length !== before) throw new Error("throttled login hashed");
  console.log(JSON.stringify({ ok: true, sample: snapshot().slice(-1)[0] }));
} finally {
  await app.close();
  cleanup(dir);
}
`,
    );
    try {
      const probe = spawnSync(
        join(process.cwd(), "node_modules/.bin/tsx"),
        ["--require", patchPath, childPath],
        { cwd: process.cwd(), encoding: "utf8" },
      );
      assert.equal(probe.status, 0, probe.stderr || probe.stdout);
      assert.match(probe.stdout, /"ok":true/);
    } finally {
      cleanup(probeDir);
    }
  });

  it("AC-6: locks one account and client after ten failures across API, web, and email variants", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    let now = new Date("2027-03-01T12:00:00.000Z");
    const app = await startApp(dir, () => now);
    try {
      const email = "staff@northline.example.com";
      for (let i = 0; i < 5; i += 1) {
        const fail = await apiLoginFrom(app, i % 2 === 0 ? email : "  STAFF@northline.example.com  ", IP_A, "bad-password-xx");
        assert.equal(fail.statusCode, 401);
      }
      for (let i = 0; i < 5; i += 1) {
        const fail = await webLoginFrom(app, "Staff@northline.example.com", IP_A, "bad-password-xx", {
          "x-forwarded-for": `203.0.113.${i + 1}`,
          forwarded: `for=203.0.113.${i + 20}`,
          "x-real-ip": `198.51.100.${i + 1}`,
        });
        assert.equal(fail.statusCode, 401);
      }
      const eleventh = await app.inject({
        method: "POST",
        url: "/v1/t/northline/auth/login",
        remoteAddress: IP_A,
        headers: { "x-forwarded-for": "203.0.113.99", forwarded: "for=198.51.100.99", "x-real-ip": "192.0.2.99" },
        payload: { email, password: TEST_PASSWORD },
      });
      assert.equal(eleventh.statusCode, 429);
      assert.equal((eleventh.json() as { error: { code: string; message: string } }).error.code, "too_many_attempts");
      assert.equal((eleventh.json() as { error: { message: string } }).error.message, THROTTLED);

      for (let i = 0; i < 10; i += 1) {
        const fail = await apiLoginFrom(app, "unknown-lock@northline.example.com", IP_B, "bad-password-xx");
        assert.equal(fail.statusCode, 401);
      }
      const unknownBlocked = await apiLoginFrom(app, "unknown-lock@northline.example.com", IP_B, TEST_PASSWORD);
      assert.equal(unknownBlocked.statusCode, 429);

      now = new Date("2027-03-01T12:15:00.000Z");
      const afterWindow = await apiLoginFrom(app, email, IP_A);
      assert.equal(afterWindow.statusCode, 200);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });

  it("AC-7: isolates account lockout by client IP and tenant, and clears only the matching bucket", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const email = "buyer1@northline.example.com";
      for (let i = 0; i < 10; i += 1) {
        assert.equal((await apiLoginFrom(app, email, IP_A, "bad-password-xx")).statusCode, 401);
      }
      assert.equal((await apiLoginFrom(app, email, IP_A)).statusCode, 429);

      const otherIp = await apiLoginFrom(app, email, IP_B);
      assert.equal(otherIp.statusCode, 200);
      assert.equal((await apiLoginFrom(app, email, IP_A)).statusCode, 429);

      for (let i = 0; i < 9; i += 1) {
        assert.equal((await apiLoginFrom(app, "staff@northline.example.com", IP_C, "bad-password-xx")).statusCode, 401);
      }
      assert.equal((await apiLoginFrom(app, "staff@northline.example.com", IP_C)).statusCode, 200);
      for (let i = 0; i < 10; i += 1) {
        assert.equal((await apiLoginFrom(app, "staff@northline.example.com", IP_C, "bad-password-xx")).statusCode, 401);
      }
      assert.equal((await apiLoginFrom(app, "staff@northline.example.com", IP_C)).statusCode, 429);

      for (let i = 0; i < 10; i += 1) {
        const harborFail = await app.inject({
          method: "POST",
          url: "/v1/t/harbor/auth/login",
          remoteAddress: IP_A,
          payload: { email: "buyer1@harbor.example.com", password: "bad-password-xx" },
        });
        assert.equal(harborFail.statusCode, 401);
      }
      const northlineOther = await apiLoginFrom(app, "buyer2@northline.example.com", "203.0.113.40");
      assert.equal(northlineOther.statusCode, 200);
      const harborBlocked = await app.inject({
        method: "POST",
        url: "/v1/t/harbor/auth/login",
        remoteAddress: IP_A,
        payload: { email: "buyer1@harbor.example.com", password: TEST_PASSWORD },
      });
      assert.equal(harborBlocked.statusCode, 429);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });

  it("AC-8: applies a fifty-failure client IP cap that a successful sign-in does not reset", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      for (let i = 0; i < 49; i += 1) {
        const fail = await apiLoginFrom(app, `spray${i}@northline.example.com`, IP_A, "bad-password-xx");
        assert.equal(fail.statusCode, 401);
      }
      const success = await apiLoginFrom(app, "buyer1@northline.example.com", IP_A);
      assert.equal(success.statusCode, 200);
      const fiftieth = await apiLoginFrom(app, "spray-last@northline.example.com", IP_A, "bad-password-xx");
      assert.equal(fiftieth.statusCode, 401);
      const blocked = await apiLoginFrom(app, "buyer2@northline.example.com", IP_A);
      assert.equal(blocked.statusCode, 429);
      const otherIp = await apiLoginFrom(app, "buyer2@northline.example.com", IP_B);
      assert.equal(otherIp.statusCode, 200);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });

  it("AC-9: caps concurrent failures and rejects login if credentials change during verification", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    const db = openTenant(dir, "northline");
    try {
      const attempts = await Promise.all(
        Array.from({ length: 12 }, () => apiLoginFrom(app, "buyer4@northline.example.com", IP_A, "bad-password-xx")),
      );
      const unauthorized = attempts.filter((response) => response.statusCode === 401);
      const throttled = attempts.filter((response) => response.statusCode === 429);
      assert.equal(unauthorized.length, 10);
      assert.equal(throttled.length, 2);

      const clock = { now: () => new Date("2027-04-01T12:00:00.000Z"), today: () => "2027-04-01" };
      const throttle = new LoginThrottle();
      const user = db.get<{ id: string }>("SELECT id FROM users WHERE email = ?", ["buyer1@northline.example.com"])!;
      const sessionsBefore = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", [user.id])?.n ?? 0);

      const pendingDisable = login(
        db,
        clock,
        throttle,
        "northline",
        "buyer1@northline.example.com",
        TEST_PASSWORD,
        IP_B,
      );
      setUserStatus(db, clock, user.id, "disabled", null);
      await assert.rejects(pendingDisable, (error: unknown) => error instanceof AppError && error.status === 401);
      const sessionsAfterDisable = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", [user.id])?.n ?? 0);
      assert.equal(sessionsAfterDisable, sessionsBefore);

      setUserStatus(db, clock, user.id, "active", null);
      const next = await hashPassword(runtimePassword());
      const pendingReset = login(
        db,
        clock,
        new LoginThrottle(),
        "northline",
        "buyer1@northline.example.com",
        TEST_PASSWORD,
        IP_C,
      );
      db.run("UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?", [next.hash, next.salt, user.id]);
      await assert.rejects(pendingReset, (error: unknown) => error instanceof AppError && error.status === 401);
      const sessionsAfterReset = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", [user.id])?.n ?? 0);
      assert.equal(sessionsAfterReset, sessionsBefore);
    } finally {
      db.close();
      await app.close();
      cleanup(dir);
    }
  });
});
