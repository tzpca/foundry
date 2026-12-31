import {
  HARBOR,
  NORTHLINE,
  USERS,
  expect,
  signIn,
  signOut,
  skuIdByCode,
  test,
} from "./helpers";

test.describe("AC-20 cross-tenant isolation through UI and API", () => {
  test("northline session never returns harbor data and shared SKU prices differ", async ({
    page,
  }) => {
    await signIn(page, HARBOR, USERS.harborBuyer);
    await page.goto(`/t/${HARBOR}/catalog?q=SHARED-100`);
    const harborPrice = page.locator("main table").getByText(/CAD .+ · /);
    await expect(harborPrice).toBeVisible();
    const harborPriceText = (await harborPrice.innerText()).trim();
    const harborSkuId = await skuIdByCode(page, HARBOR, "SHARED-100");
    await page.getByRole("link", { name: "SHARED-100", exact: true }).click();
    const harborDocHref = await page
      .locator("main")
      .getByRole("link", { name: "Shared bolt spec sheet" })
      .getAttribute("href");
    expect(harborDocHref).toBeTruthy();
    const harborDocumentId = harborDocHref!.split("/").pop()!;
    await expect(page.getByText("Harbor Building Materials")).toBeVisible();
    await signOut(page);

    await signIn(page, NORTHLINE, USERS.northlineBuyer);
    await page.goto(`/t/${NORTHLINE}/catalog?q=SHARED-100`);
    const northlinePrice = page.locator("main table").getByText(/USD .+ · /);
    await expect(northlinePrice).toBeVisible();
    const northlinePriceText = (await northlinePrice.innerText()).trim();
    expect(northlinePriceText).not.toBe(harborPriceText);
    await expect(page.getByText("Northline Industrial Supply")).toBeVisible();
    await expect(page.getByText("Harbor Building Materials")).toHaveCount(0);
    const northlineSkuId = await skuIdByCode(page, NORTHLINE, "SHARED-100");
    expect(northlineSkuId).not.toBe(harborSkuId);

    const harborCatalog = await page.goto(`/t/${HARBOR}/catalog`);
    expect(harborCatalog?.url()).toContain(`/t/${HARBOR}/login`);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect(page.getByText("Harbor Building Materials")).toBeVisible();
    await expect(page.getByText("CAD ")).toHaveCount(0);

    const harborSkuPage = await page.goto(`/t/${HARBOR}/catalog/${harborSkuId}`);
    expect(harborSkuPage?.url()).toContain(`/t/${HARBOR}/login`);

    const northlineCookies = await page.context().cookies();
    const northlineSession = northlineCookies.find(
      (cookie) => cookie.name === "foundry_session_northline",
    );
    expect(northlineSession).toBeTruthy();

    const harborMe = await page.request.get(`/v1/t/${HARBOR}/auth/me`);
    expect(harborMe.status()).toBe(401);
    const harborMeBody = await harborMe.json();
    expect(JSON.stringify(harborMeBody)).not.toContain("Harbor");
    expect(JSON.stringify(harborMeBody)).not.toContain("CAD");

    const harborSkus = await page.request.get(`/v1/t/${HARBOR}/catalog/skus?q=SHARED-100`);
    expect(harborSkus.status()).toBe(401);

    const stolenHarborCookie = await page.request.get(`/v1/t/${HARBOR}/auth/me`, {
      headers: { Cookie: `foundry_session_harbor=${northlineSession!.value}` },
    });
    expect(stolenHarborCookie.status()).toBe(401);

    await page.goto(`/t/${NORTHLINE}/catalog`);
    const foreignSkuPage = await page.request.get(`/t/${NORTHLINE}/catalog/${harborSkuId}`);
    expect(foreignSkuPage.status()).toBe(404);
    expect(await foreignSkuPage.text()).not.toContain("Harbor");
    expect(await foreignSkuPage.text()).not.toContain("CAD");

    const foreignSkuApi = await page.request.get(
      `/v1/t/${NORTHLINE}/catalog/skus/${harborSkuId}`,
    );
    expect(foreignSkuApi.status()).toBe(404);
    const foreignSkuJson = await foreignSkuApi.text();
    expect(foreignSkuJson).not.toContain("Harbor");
    expect(foreignSkuJson).not.toContain(harborPriceText);

    const foreignDocPage = await page.request.get(
      `/t/${NORTHLINE}/documents/${harborDocumentId}`,
    );
    expect(foreignDocPage.status()).toBe(404);
    const foreignDocApi = await page.request.get(
      `/v1/t/${NORTHLINE}/catalog/documents/${harborDocumentId}`,
    );
    expect(foreignDocApi.status()).toBe(404);

    const harborDocOnHarborPath = await page.request.get(
      `/t/${HARBOR}/documents/${harborDocumentId}`,
      { maxRedirects: 0 },
    );
    expect([302, 401, 404]).toContain(harborDocOnHarborPath.status());
    expect(await harborDocOnHarborPath.text()).not.toContain("%PDF");
    expect(await harborDocOnHarborPath.text()).not.toContain("Harbor Building Materials catalog");
  });
});
