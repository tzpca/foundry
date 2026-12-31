import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateTenantDb, openPlatformDb } from "../../src/db/migrate.js";
import { getTenantBySlug } from "../../src/platform/registry.js";
import { apiLogin, cleanup, seedDemo, startApp, tempDir, TEST_PASSWORD } from "./helpers.js";

describe("AC-4 auth", () => {
  it("stores scrypt hashes, binds sessions to a tenant, and enforces CSRF, expiry, logout, and throttle", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    let now = new Date("2026-06-01T12:00:00.000Z");
    const app = await startApp(dir, () => now);
    try {
      const platform = openPlatformDb(dir);
      const tenant = getTenantBySlug(platform, "northline")!;
      platform.close();
      const db = migrateTenantDb(dir, tenant.id);
      const user = db.get<{ password_hash: string; password_salt: string; email: string }>(
        "SELECT password_hash, password_salt, email FROM users WHERE email = ?",
        ["buyer1@northline.example.com"],
      )!;
      assert.equal(user.password_hash.includes(TEST_PASSWORD), false);
      assert.ok(user.password_salt.length >= 16);
      assert.notEqual(user.password_hash, TEST_PASSWORD);
      db.close();

      const login = await app.inject({
        method: "POST",
        url: "/v1/t/northline/auth/login",
        payload: { email: "buyer1@northline.example.com", password: TEST_PASSWORD },
      });
      assert.equal(login.statusCode, 200);
      const setCookie = String(login.headers["set-cookie"]);
      assert.match(setCookie, /foundry_session_northline=/);
      assert.match(setCookie, /HttpOnly/i);
      const cookie = setCookie.split(";")[0]!;
      const csrf = (login.json() as { csrfToken: string }).csrfToken;

      const wrong = await app.inject({ method: "POST", url: "/v1/t/northline/auth/login", payload: { email: "buyer1@northline.example.com", password: "wrong-password" } });
      const unknown = await app.inject({ method: "POST", url: "/v1/t/northline/auth/login", payload: { email: "nobody@northline.example.com", password: TEST_PASSWORD } });
      assert.equal(wrong.statusCode, 401);
      assert.equal(unknown.statusCode, 401);
      assert.equal(wrong.json().error.message, unknown.json().error.message);

      const cross = await app.inject({ method: "GET", url: "/v1/t/harbor/auth/me", headers: { cookie } });
      assert.equal(cross.statusCode, 401);

      const noCsrf = await app.inject({ method: "POST", url: "/v1/t/northline/auth/logout", headers: { cookie } });
      assert.equal(noCsrf.statusCode, 403);

      const logout = await app.inject({
        method: "POST",
        url: "/v1/t/northline/auth/logout",
        headers: { cookie, "x-csrf-token": csrf },
      });
      assert.equal(logout.statusCode, 200);
      const after = await app.inject({ method: "GET", url: "/v1/t/northline/auth/me", headers: { cookie } });
      assert.equal(after.statusCode, 401);

      const again = await apiLogin(app, "northline", "buyer1@northline.example.com");
      now = new Date("2026-06-02T01:00:00.000Z");
      const expired = await app.inject({ method: "GET", url: "/v1/t/northline/auth/me", headers: { cookie: again.cookie } });
      assert.equal(expired.statusCode, 401);

      now = new Date("2026-06-02T02:00:00.000Z");
      for (let i = 0; i < 10; i += 1) {
        const fail = await app.inject({
          method: "POST",
          url: "/v1/t/northline/auth/login",
          payload: { email: "staff@northline.example.com", password: "bad-password-xx" },
        });
        assert.equal(fail.statusCode, 401);
      }
      const eleventh = await app.inject({
        method: "POST",
        url: "/v1/t/northline/auth/login",
        payload: { email: "staff@northline.example.com", password: "bad-password-xx" },
      });
      assert.equal(eleventh.statusCode, 429);
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
