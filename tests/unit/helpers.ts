import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../../src/app.js";
import type { AppConfig } from "../../src/config.js";
import { runSeed } from "../../seed/run.js";

export const TEST_PASSWORD = "UnitTestPass1";

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "foundry-"));
}

export function cleanup(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

export async function startApp(dataDir: string, clock?: () => Date) {
  const config: AppConfig = {
    dataDir,
    port: 0,
    host: "127.0.0.1",
    secureCookies: false,
    clock,
  };
  const app = await buildApp(config);
  await app.ready();
  return app;
}

export async function seedDemo(dataDir: string) {
  await runSeed(dataDir, { FOUNDRY_DEMO_PASSWORD: TEST_PASSWORD });
}

export function cookieFrom(response: { headers: Record<string, unknown> }, slug: string): string {
  const raw = response.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  const match = list.find((item) => String(item).startsWith(`foundry_session_${slug}=`));
  if (!match) throw new Error("missing session cookie");
  return String(match).split(";")[0]!;
}

export async function apiLogin(app: Awaited<ReturnType<typeof buildApp>>, slug: string, email: string, password = TEST_PASSWORD) {
  const response = await app.inject({
    method: "POST",
    url: `/v1/t/${slug}/auth/login`,
    payload: { email, password },
  });
  if (response.statusCode !== 200) {
    throw new Error(`login failed ${response.statusCode} ${response.body}`);
  }
  const body = response.json() as { csrfToken: string };
  return { cookie: cookieFrom(response, slug), csrf: body.csrfToken, response };
}
