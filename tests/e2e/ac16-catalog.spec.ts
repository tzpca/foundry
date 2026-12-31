import {
  NORTHLINE,
  USERS,
  expect,
  expectSecurityHeaders,
  openSkuByCode,
  signIn,
  test,
} from "./helpers";

test.describe("AC-16 catalog search, SKU detail, documents, and price labels", () => {
  test("buyer searches, filters, opens a SKU, downloads a document, and sees price labels change", async ({
    page,
  }) => {
    await signIn(page, NORTHLINE, USERS.northlineBuyer);

    await page.goto(`/t/${NORTHLINE}/catalog`);
    await expect(page.getByRole("heading", { name: "Catalog" })).toBeVisible();
    await page.getByLabel("Search").fill("hex");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page.getByRole("link", { name: "SHARED-100", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "NO-009", exact: true })).toHaveCount(0);

    await page.goto(`/t/${NORTHLINE}/catalog`);
    await page.getByRole("checkbox", { name: /1\/4/ }).check();
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page.getByRole("link", { name: "NO-002", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "NO-003", exact: true })).toHaveCount(0);

    await openSkuByCode(page, NORTHLINE, "SHARED-100");
    const main = page.locator("main");
    await expect(main.getByRole("heading", { name: "Attributes" })).toBeVisible();
    await expect(main.getByText("Diameter: 3/8")).toBeVisible();
    await expect(main.getByRole("heading", { name: "UOMs" })).toBeVisible();
    await expect(main.getByRole("cell", { name: "100 EA" })).toBeVisible();
    await expect(main.getByRole("heading", { name: "Cross-references" })).toBeVisible();
    await expect(main.getByText("manufacturer: MFG-SHARED-100")).toBeVisible();
    await expect(main.getByText("customer: CUST-SHARED-9")).toBeVisible();
    await expect(main.getByRole("heading", { name: "Documents" })).toBeVisible();

    const downloadPromise = page.waitForEvent("download");
    const documentResponsePromise = page.waitForResponse(
      (response) =>
        response.url().includes(`/t/${NORTHLINE}/documents/`) && response.ok(),
    );
    await main.getByRole("link", { name: "Shared bolt spec sheet" }).click();
    const documentResponse = await documentResponsePromise;
    expect(documentResponse.headers()["content-type"]).toContain("pdf");
    expect(documentResponse.headers()["x-content-type-options"]).toBe("nosniff");
    const download = await downloadPromise.catch(() => null);
    if (download) {
      expect(download.suggestedFilename().toLowerCase()).toContain("pdf");
    }

    await openSkuByCode(page, NORTHLINE, "NO-009");
    await expect(page.locator("main").getByText("USD 12.25 · List price")).toBeVisible();
    const priceForm = page.locator("main form").filter({
      has: page.getByRole("button", { name: "Update price" }),
    });
    await priceForm.getByLabel("Quantity").fill("10");
    await priceForm.getByRole("button", { name: "Update price" }).click();
    await expect(page.locator("main").getByText("USD 11.75 · Quantity break")).toBeVisible();

    await page.goto(`/t/${NORTHLINE}/catalog?q=SHARED-100&uom=EA&qty=1`);
    await expect(page.getByText("USD 9.05 · Contract price")).toBeVisible();
    await page.getByLabel("UOM").fill("BX");
    await page.getByLabel("Quantity").fill("1");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page.getByText("USD 922.50 · List price")).toBeVisible();

    const catalogResponse = await page.goto(`/t/${NORTHLINE}/catalog`);
    expect(catalogResponse).toBeTruthy();
    await expectSecurityHeaders(catalogResponse!.headers());
  });
});
