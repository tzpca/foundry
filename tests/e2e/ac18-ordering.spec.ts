import {
  NORTHLINE,
  USERS,
  apiMe,
  clearCart,
  demoPassword,
  expect,
  signIn,
  signOut,
  skuIdByCode,
  test,
} from "./helpers";

async function addSkuToCart(page: import("@playwright/test").Page, sku: string) {
  const skuId = await skuIdByCode(page, NORTHLINE, sku);
  const me = await apiMe(page, NORTHLINE);
  const response = await page.request.post(`/v1/t/${NORTHLINE}/cart/lines`, {
    headers: { "X-CSRF-Token": me.csrfToken },
    data: { skuId, uomCode: "EA", qty: 1 },
  });
  expect(response.ok()).toBeTruthy();
}

async function fillCheckout(
  page: import("@playwright/test").Page,
  options: {
    kind: "order" | "rfq";
    poNumber?: string;
    locationLabel?: string;
    termsLabel?: string;
  },
) {
  await page.goto(`/t/${NORTHLINE}/checkout`);
  if (options.kind === "rfq") {
    await page.getByLabel("Request quote (RFQ)").check();
  } else {
    await page.getByLabel("Submit order").check();
  }
  await page.getByLabel("PO number").fill(options.poNumber ?? "");
  if (options.locationLabel) {
    await page.getByLabel("Ship to").selectOption({ label: options.locationLabel });
  }
  if (options.termsLabel) {
    await page.getByLabel("Payment terms").selectOption({ label: options.termsLabel });
  }
  await page.getByRole("button", { name: "Review" }).click();
}

test.describe("AC-18 order, RFQ quote acceptance, and checkout validation", () => {
  test("buyer submits an order and RFQ; staff quotes; buyer accepts; invalid checkout is rejected", async ({
    page,
    playwright,
  }) => {
    await signIn(page, NORTHLINE, USERS.northlineBuyer);
    await clearCart(page, NORTHLINE);
    await addSkuToCart(page, "NO-013");

    await fillCheckout(page, {
      kind: "order",
      poNumber: "",
      locationLabel: "Alpha Branch",
      termsLabel: "Net 30",
    });
    await page.getByRole("button", { name: "Place order" }).click();
    await expect(page.getByRole("alert")).toHaveText("PO number is required for orders.");

    const otherContext = await playwright.request.newContext({
      baseURL: "http://127.0.0.1:3000",
    });
    const otherLogin = await otherContext.post(`/v1/t/${NORTHLINE}/auth/login`, {
      data: { email: USERS.northlineBuyerOther, password: demoPassword() },
    });
    expect(otherLogin.ok()).toBeTruthy();
    const otherLocResponse = await otherContext.get(`/v1/t/${NORTHLINE}/account/locations`);
    expect(otherLocResponse.ok()).toBeTruthy();
    const otherLocBody = (await otherLocResponse.json()) as {
      items: Array<{ id: string; name: string }>;
    };
    const otherLocationId = otherLocBody.items[0]?.id;
    expect(otherLocationId).toBeTruthy();
    await otherContext.dispose();
    await page.goto(`/t/${NORTHLINE}/checkout`);
    await page.getByLabel("Submit order").check();
    await page.getByLabel("PO number").fill("PO-E2E-BADLOC");
    await page.getByLabel("Payment terms").selectOption({ label: "Net 30" });
    await page.locator('select[name="locationId"]').evaluate((select, locationId) => {
      const option = document.createElement("option");
      option.value = locationId;
      option.textContent = "Other company location";
      select.appendChild(option);
      select.value = locationId;
    }, otherLocationId!);
    await page.getByRole("button", { name: "Review" }).click();
    await page.getByRole("button", { name: "Place order" }).click();
    await expect(page.getByRole("alert")).toHaveText(
      "Ship to must be an active location of your company.",
    );

    await page.goto(`/t/${NORTHLINE}/checkout`);
    await page.getByLabel("Submit order").check();
    await page.getByLabel("PO number").fill("PO-E2E-BADTERMS");
    await page.getByLabel("Ship to").selectOption({ label: "Alpha Branch" });
    await page.locator('select[name="paymentTermsCode"]').evaluate((select) => {
      const option = document.createElement("option");
      option.value = "NET_60";
      option.textContent = "Net 60";
      select.appendChild(option);
      select.value = "NET_60";
    });
    await page.getByRole("button", { name: "Review" }).click();
    await page.getByRole("button", { name: "Place order" }).click();
    await expect(page.getByRole("alert")).toHaveText(
      "Payment terms are not allowed for this company.",
    );

    const poNumber = `PO-E2E-${Date.now()}`;
    await fillCheckout(page, {
      kind: "order",
      poNumber,
      locationLabel: "Alpha Branch",
      termsLabel: "Net 30",
    });
    await expect(page.getByRole("heading", { name: "Review" })).toBeVisible();
    await expect(page.getByText(`PO number: ${poNumber}`)).toBeVisible();
    await page.getByRole("button", { name: "Place order" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("SO-");
    await expect(page.getByText("Status: submitted")).toBeVisible();
    await expect(page.getByText(`PO number: ${poNumber}`)).toBeVisible();
    const orderNumber = (await page.getByRole("heading", { level: 1 }).innerText()).trim();

    await page.getByRole("link", { name: "My orders" }).click();
    await expect(page.getByRole("heading", { name: "My orders" })).toBeVisible();
    await expect(page.getByRole("link", { name: orderNumber })).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(orderNumber) })).toContainText(poNumber);

    await addSkuToCart(page, "NO-014");
    await fillCheckout(page, {
      kind: "rfq",
      locationLabel: "Alpha Job Site",
    });
    await page.getByRole("button", { name: "Submit RFQ" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("RFQ-");
    await expect(page.getByText("Status: submitted")).toBeVisible();
    const rfqNumber = (await page.getByRole("heading", { level: 1 }).innerText()).trim();
    const rfqUrl = page.url();
    const rfqId = rfqUrl.split("/").pop()!;

    await signOut(page);
    await signIn(page, NORTHLINE, USERS.northlineStaff);
    const rfqDetail = await page.request.get(`/v1/t/${NORTHLINE}/orders/${rfqId}`);
    expect(rfqDetail.ok()).toBeTruthy();
    const rfqBody = (await rfqDetail.json()) as { lines: Array<{ id: string }> };
    const lineId = rfqBody.lines[0]?.id;
    expect(lineId).toBeTruthy();

    await page.goto(`/t/${NORTHLINE}/admin/rfqs`);
    await page.getByLabel("RFQ ID").fill(rfqId);
    await page.getByLabel("Line ID").fill(lineId!);
    await page.getByLabel("Quoted unit price (minor)").fill("1500");
    await page.getByRole("button", { name: "Quote RFQ" }).click();
    await expect(page.getByText("Status: quoted")).toBeVisible();

    await signOut(page);
    await signIn(page, NORTHLINE, USERS.northlineBuyer);
    await page.goto(`/t/${NORTHLINE}/quotes`);
    await page.getByRole("link", { name: rfqNumber }).click();
    await expect(page.getByText("Status: quoted")).toBeVisible();
    await page.getByRole("button", { name: "Accept quote" }).click();
    await expect(page.getByText("Status: accepted")).toBeVisible();
  });
});
