import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test as base, type Page } from "@playwright/test";

export const NORTHLINE = "northline";
export const HARBOR = "harbor";

export const USERS = {
  northlineBuyer: "buyer1@northline.example.com",
  northlineBuyerOther: "buyer3@northline.example.com",
  northlineAdmin: "admin@northline.example.com",
  northlineStaff: "staff@northline.example.com",
  harborBuyer: "buyer1@harbor.example.com",
  harborAdmin: "admin@harbor.example.com",
} as const;

const BASE_URL = "http://127.0.0.1:3000";

let serverProcess: ChildProcess | undefined;
let dataDir: string | undefined;
let startedByTests = false;
const LOCK_DIR = join(tmpdir(), "foundry-e2e-lock");
const RUNTIME_DIR = join(tmpdir(), "foundry-e2e-runtime");
const PASSWORD_FILE = join(RUNTIME_DIR, "demo-password");

function readSharedPassword(): string | undefined {
  if (!existsSync(PASSWORD_FILE)) return undefined;
  const value = readFileSync(PASSWORD_FILE, "utf8").trim();
  return value || undefined;
}

function writeSharedPassword(password: string): void {
  mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  chmodSync(RUNTIME_DIR, 0o700);
  const tempFile = `${PASSWORD_FILE}.${process.pid}.tmp`;
  writeFileSync(tempFile, password, { encoding: "utf8", mode: 0o600 });
  chmodSync(tempFile, 0o600);
  renameSync(tempFile, PASSWORD_FILE);
  chmodSync(PASSWORD_FILE, 0o600);
}

function clearSharedPassword(): void {
  rmSync(RUNTIME_DIR, { recursive: true, force: true });
}

export function demoPassword(): string {
  const fromEnv = process.env.FOUNDRY_DEMO_PASSWORD;
  if (fromEnv) return fromEnv;
  const shared = readSharedPassword();
  if (!shared) {
    throw new Error("Shared E2E demo password is not available");
  }
  return shared;
}

export function newUserPassword(): string {
  return crypto.randomBytes(18).toString("base64url");
}

async function loginPageReady(): Promise<boolean> {
  try {
    const response = await fetch(`${BASE_URL}/t/northline/login`);
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForLoginPage(timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await loginPageReady()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Foundry did not become ready on http://127.0.0.1:3000");
}

function runNpm(script: string, env: NodeJS.ProcessEnv): void {
  const result = spawnSync("npm", ["run", script], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `npm run ${script} failed (${result.status}): ${result.stderr || result.stdout}`,
    );
  }
}

async function acquireSuiteLock(timeoutMs = 120_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      mkdirSync(LOCK_DIR);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("Timed out waiting for the Foundry E2E suite lock");
}

function releaseSuiteLock(): void {
  rmSync(LOCK_DIR, { recursive: true, force: true });
}

export async function ensureFoundryServer(): Promise<void> {
  if (await loginPageReady()) {
    demoPassword();
    return;
  }

  dataDir = mkdtempSync(join(tmpdir(), "foundry-e2e-"));
  let password = process.env.FOUNDRY_DEMO_PASSWORD;
  if (!password) {
    clearSharedPassword();
    password = crypto.randomBytes(18).toString("base64url");
    writeSharedPassword(password);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FOUNDRY_DATA_DIR: dataDir,
    FOUNDRY_DEMO_PASSWORD: password,
    FOUNDRY_PORT: "3000",
    FOUNDRY_HOST: "127.0.0.1",
    FOUNDRY_SECURE_COOKIES: "false",
  };

  runNpm("migrate", env);
  runNpm("seed", env);

  serverProcess = spawn("npm", ["start"], {
    cwd: process.cwd(),
    env,
    stdio: "ignore",
  });
  startedByTests = true;
  await waitForLoginPage();
}

export async function stopFoundryServer(): Promise<void> {
  if (!startedByTests) return;
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (!serverProcess.killed) serverProcess.kill("SIGKILL");
  }
  serverProcess = undefined;
  startedByTests = false;
  if (dataDir) {
    rmSync(dataDir, { recursive: true, force: true });
    dataDir = undefined;
  }
  clearSharedPassword();
}

export const test = base.extend({
  foundryServer: [
    async ({}, use) => {
      await acquireSuiteLock();
      try {
        await ensureFoundryServer();
        await use();
      } finally {
        releaseSuiteLock();
      }
    },
    { auto: true },
  ],
});

export { expect };

export async function signIn(
  page: Page,
  slug: string,
  email: string,
  password = demoPassword(),
): Promise<void> {
  await page.goto(`/t/${slug}/login`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

export async function signOut(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
}

export async function csrfToken(page: Page): Promise<string> {
  const field = page.locator('input[name="_csrf"]').first();
  await expect(field).toHaveCount(1);
  return field.inputValue();
}

export async function apiMe(page: Page, slug: string) {
  const response = await page.request.get(`/v1/t/${slug}/auth/me`);
  expect(response.ok()).toBeTruthy();
  return response.json() as Promise<{
    csrfToken: string;
    user: { email: string; role: string; companyId: string | null };
  }>;
}

export async function clearCart(page: Page, slug: string): Promise<void> {
  const me = await apiMe(page, slug);
  const response = await page.request.delete(`/v1/t/${slug}/cart`, {
    headers: { "X-CSRF-Token": me.csrfToken },
  });
  expect(response.ok()).toBeTruthy();
}

export async function openSkuByCode(page: Page, slug: string, sku: string): Promise<void> {
  await page.goto(`/t/${slug}/catalog?q=${encodeURIComponent(sku)}`);
  await page.getByRole("link", { name: sku, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(sku);
}

export async function skuIdByCode(page: Page, slug: string, sku: string): Promise<string> {
  const response = await page.request.get(
    `/v1/t/${slug}/catalog/skus?q=${encodeURIComponent(sku)}&limit=25`,
  );
  expect(response.ok()).toBeTruthy();
  const body = (await response.json()) as { items: Array<{ id: string; sku: string }> };
  const match = body.items.find((item) => item.sku === sku);
  if (!match) throw new Error(`SKU ${sku} not found in ${slug}`);
  return match.id;
}

export function tinyPdf(): Buffer {
  return Buffer.from(
    "%PDF-1.1\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\ntrailer<< /Root 1 0 R >>\n%%EOF\n",
    "utf8",
  );
}

export const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
} as const;

export async function expectSecurityHeaders(
  headers: Record<string, string>,
): Promise<void> {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(headers[name], name).toBe(value);
  }
}

export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
}

export async function expectLabelledControls(page: Page): Promise<void> {
  const unnamed = await page.evaluate(() => {
    const controls = Array.from(
      document.querySelectorAll("input, select, textarea, button"),
    ) as HTMLElement[];
    return controls
      .filter((el) => {
        if (el instanceof HTMLInputElement && el.type === "hidden") return false;
        const labelled =
          (el.getAttribute("aria-label") || "").trim() ||
          (el.getAttribute("aria-labelledby") || "").trim() ||
          (el.id && document.querySelector(`label[for="${el.id}"]`)) ||
          el.closest("label");
        if (el instanceof HTMLButtonElement) {
          return !(labelled || (el.textContent || "").trim());
        }
        return !labelled;
      })
      .map((el) => `${el.tagName.toLowerCase()}[name="${el.getAttribute("name") || ""}"]`);
  });
  expect(unnamed, "unlabelled controls").toEqual([]);
}
