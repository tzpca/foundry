import {
  NORTHLINE,
  USERS,
  apiMe,
  clearCart,
  expect,
  expectLabelledControls,
  expectNoHorizontalOverflow,
  expectSecurityHeaders,
  openSkuByCode,
  signIn,
  skuIdByCode,
  test,
} from "./helpers";

const MOBILE = { width: 390, height: 844 };

async function assertPageHygiene(page: import("@playwright/test").Page, path: string) {
  const thirdParty: string[] = [];
  const onRequest = (request: import("@playwright/test").Request) => {
    const url = new URL(request.url());
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      thirdParty.push(request.url());
    }
  };
  page.on("request", onRequest);
  const response = await page.goto(path);
  expect(response, path).toBeTruthy();
  await expectSecurityHeaders(response!.headers());
  await expectLabelledControls(page);
  await expectNoHorizontalOverflow(page);
  page.off("request", onRequest);
  expect(thirdParty, `${path} third-party requests`).toEqual([]);
}

test.describe("AC-21 security headers, keyboard access, labelled controls, mobile overflow", () => {
  test("required pages send security headers, stay first-party, and fit 390x844", async ({
    page,
  }) => {
    await page.setViewportSize(MOBILE);

    const login = await page.goto(`/t/${NORTHLINE}/login`);
    await expectSecurityHeaders(login!.headers());
    await expectLabelledControls(page);
    await page.keyboard.press("Tab");
    await expect(page.locator(":focus")).toBeVisible();

    await signIn(page, NORTHLINE, USERS.northlineBuyer);
    await clearCart(page, NORTHLINE);
    const skuId = await skuIdByCode(page, NORTHLINE, "NO-009");
    const me = await apiMe(page, NORTHLINE);
    const added = await page.request.post(`/v1/t/${NORTHLINE}/cart/lines`, {
      headers: { "X-CSRF-Token": me.csrfToken },
      data: { skuId, uomCode: "EA", qty: 1 },
    });
    expect(added.ok()).toBeTruthy();

    await assertPageHygiene(page, `/t/${NORTHLINE}/catalog`);
    await page.keyboard.press("Tab");
    await expect(page.locator("a.skip")).toBeFocused();
    await page.keyboard.press("Tab");
    const focusedAfterSkip = page.locator(":focus");
    await expect(focusedAfterSkip).toBeVisible();

    await openSkuByCode(page, NORTHLINE, "SHARED-100");
    await assertPageHygiene(page, page.url().replace("http://127.0.0.1:3000", ""));
    await assertPageHygiene(page, `/t/${NORTHLINE}/quick-order`);
    await assertPageHygiene(page, `/t/${NORTHLINE}/cart`);
    await assertPageHygiene(page, `/t/${NORTHLINE}/checkout`);

    await page.goto(`/t/${NORTHLINE}/login`);
    await signIn(page, NORTHLINE, USERS.northlineAdmin);
    await assertPageHygiene(page, `/t/${NORTHLINE}/admin`);
    await assertPageHygiene(page, `/t/${NORTHLINE}/admin/companies`);
    await assertPageHygiene(page, `/t/${NORTHLINE}/admin/catalog`);
    await assertPageHygiene(page, `/t/${NORTHLINE}/admin/pricing`);
  });
});
