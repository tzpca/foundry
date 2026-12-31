import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { cleanup, seedDemo, startApp, tempDir } from "./helpers.js";

function normalize(url: string): string {
  return url.replace(/:([A-Za-z]+)/g, "{$1}");
}

describe("AC-15 OpenAPI", () => {
  it("keeps registered /v1 routes aligned with the committed OpenAPI 3.1 document", async () => {
    const dir = tempDir();
    await seedDemo(dir);
    const app = await startApp(dir);
    try {
      const spec = parse(readFileSync("openapi/openapi.yaml", "utf8")) as {
        openapi: string;
        paths: Record<string, Record<string, unknown>>;
      };
      assert.equal(spec.openapi.startsWith("3.1"), true);
      const specRoutes = new Set<string>();
      for (const [path, methods] of Object.entries(spec.paths)) {
        for (const method of Object.keys(methods)) {
          if (method === "parameters") continue;
          specRoutes.add(`${method.toUpperCase()} ${path}`);
        }
      }
      const foundry = (app as unknown as { foundry: { registeredApi: { method: string; url: string }[] } }).foundry;
      const registered = foundry.registeredApi
        .filter((route) => route.url.startsWith("/v1"))
        .map((route) => `${route.method} ${normalize(route.url)}`);
      for (const route of registered) {
        assert.equal(specRoutes.has(route), true, `missing in OpenAPI: ${route}`);
      }
      for (const route of specRoutes) {
        assert.equal(registered.includes(route), true, `missing in app: ${route}`);
      }
      const served = await app.inject({ method: "GET", url: "/v1/openapi.json" });
      assert.equal(served.statusCode, 200);
      assert.equal(String((served.json() as { openapi: string }).openapi).startsWith("3.1"), true);

      const err = await app.inject({ method: "GET", url: "/v1/t/northline/auth/me" });
      assert.equal(err.statusCode, 401);
      const body = err.json() as { error: { code: string; message: string } };
      assert.equal(typeof body.error.code, "string");
      assert.equal(typeof body.error.message, "string");
    } finally {
      await app.close();
      cleanup(dir);
    }
  });
});
