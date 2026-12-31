import {
  NORTHLINE,
  USERS,
  apiMe,
  clearCart,
  expect,
  expectLabelledControls,
  expectNoHorizontalOverflow,
  signIn,
  skuIdByCode,
  test,
} from "./helpers";

const MOBILE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 720 };

type CartBody = {
  locationId: string | null;
  lines: Array<{
    sku: string;
    unitPriceMinor: number | null;
    lineTotalMinor: number | null;
    priceSource: string;
  }>;
  subtotalMinor: number;
};

type LocationItem = { id: string; name: string };

type OrderBody = {
  id: string;
  location_id: string;
  subtotal_minor: number;
  lines: Array<{
    sku_snapshot: string;
    unit_price_minor: number | null;
    line_total_minor: number | null;
    price_source: string | null;
  }>;
};

async function addSharedSku(page: import("@playwright/test").Page): Promise<void> {
  const skuId = await skuIdByCode(page, NORTHLINE, "SHARED-100");
  const me = await apiMe(page, NORTHLINE);
  const response = await page.request.post(`/v1/t/${NORTHLINE}/cart/lines`, {
    headers: { "X-CSRF-Token": me.csrfToken },
    data: { skuId, uomCode: "EA", qty: 1 },
  });
  expect(response.ok()).toBeTruthy();
}

async function getCart(page: import("@playwright/test").Page): Promise<CartBody> {
  const response = await page.request.get(`/v1/t/${NORTHLINE}/cart`);
  expect(response.ok()).toBeTruthy();
  return response.json() as Promise<CartBody>;
}

async function locationIdByName(
  page: import("@playwright/test").Page,
  name: string,
): Promise<string> {
  const response = await page.request.get(`/v1/t/${NORTHLINE}/account/locations`);
  expect(response.ok()).toBeTruthy();
  const body = (await response.json()) as { items: LocationItem[] };
  const match = body.items.find((item) => item.name === name);
  expect(match, `location ${name}`).toBeTruthy();
  return match!.id;
}

async function resetBuyerCart(page: import("@playwright/test").Page): Promise<void> {
  await clearCart(page, NORTHLINE);
  const cart = await getCart(page);
  expect(cart.lines).toEqual([]);
}

test.describe("AC-5 ship-to location pricing on cart, checkout, and review", () => {
  test.afterEach(async ({ page }) => {
    await signIn(page, NORTHLINE, USERS.northlineBuyer);
    await clearCart(page, NORTHLINE);
  });

  test("buyer1 sees Alpha Job Site contract prices before placing the order", async ({
    page,
  }) => {
    await signIn(page, NORTHLINE, USERS.northlineBuyer);
    await resetBuyerCart(page);
    await addSharedSku(page);

    await page.goto(`/t/${NORTHLINE}/cart`);
    await expect(page.getByRole("heading", { name: "Cart" })).toBeVisible();
    const shipTo = page.getByLabel("Ship to");
    await expect(shipTo).toBeVisible();
    await expect(page.getByRole("button", { name: "Update ship-to" })).toBeVisible();
    await shipTo.selectOption({ label: "Alpha Job Site" });
    await page.getByRole("button", { name: "Update ship-to" }).click();
    await expect(page).toHaveURL(new RegExp(`/t/${NORTHLINE}/cart/?$`));

    const cartLine = page.locator("main table").getByRole("row", { name: /SHARED-100/ });
    await expect(cartLine.getByText("USD 8.25 · Contract price")).toBeVisible();
    await expect(cartLine.getByRole("cell", { name: "USD 8.25", exact: true })).toBeVisible();
    await expect(page.locator("main")).toContainText("USD 8.25");

    const pricedCart = await getCart(page);
    expect(pricedCart.lines).toHaveLength(1);
    expect(pricedCart.lines[0]?.sku).toBe("SHARED-100");
    expect(pricedCart.lines[0]?.unitPriceMinor).toBe(825);
    expect(pricedCart.lines[0]?.lineTotalMinor).toBe(825);
    expect(pricedCart.lines[0]?.priceSource).toBe("contract");
    expect(pricedCart.subtotalMinor).toBe(825);

    await page.setViewportSize(MOBILE);
    await page.goto(`/t/${NORTHLINE}/cart`);
    await expect(page.getByLabel("Ship to")).toBeVisible();
    await expect(page.getByRole("button", { name: "Update ship-to" })).toBeVisible();
    await expectLabelledControls(page);
    await expectNoHorizontalOverflow(page);
    await page.setViewportSize(DESKTOP);

    await page.goto(`/t/${NORTHLINE}/checkout`);
    await expect(page.getByLabel("Ship to").locator("option:checked")).toHaveText(
      "Alpha Job Site",
    );
    await expect(page.locator("main")).toContainText("USD 8.25");

    await page.getByLabel("Submit order").check();
    await page.getByLabel("PO number").fill("PO-E2E-LOC-BRANCH");
    await page.getByLabel("Ship to").selectOption({ label: "Alpha Branch" });
    await page.getByLabel("Payment terms").selectOption({ label: "Net 30" });
    await page.getByRole("button", { name: "Review" }).click();
    await expect(page.getByRole("heading", { name: "Review" })).toBeVisible();
    await expect(page.locator("main")).toContainText("USD 9.05");
    await expect(page.locator("main")).toContainText("Alpha Branch");

    await page.goto(`/t/${NORTHLINE}/checkout`);
    await page.getByLabel("Submit order").check();
    const poNumber = `PO-E2E-LOC-${Date.now()}`;
    await page.getByLabel("PO number").fill(poNumber);
    await page.getByLabel("Ship to").selectOption({ label: "Alpha Job Site" });
    await page.getByLabel("Payment terms").selectOption({ label: "Net 30" });
    await page.getByRole("button", { name: "Review" }).click();
    await expect(page.getByRole("heading", { name: "Review" })).toBeVisible();

    const reviewTable = page.locator("main table");
    await expect(reviewTable.getByRole("columnheader", { name: "SKU" })).toBeVisible();
    await expect(reviewTable.getByRole("columnheader", { name: "Qty" })).toBeVisible();
    await expect(reviewTable.getByRole("columnheader", { name: "Unit price" })).toBeVisible();
    await expect(reviewTable.getByRole("columnheader", { name: "Line total" })).toBeVisible();
    const reviewLine = reviewTable.getByRole("row", { name: /SHARED-100/ });
    await expect(reviewLine.getByText("USD 8.25 · Contract price")).toBeVisible();
    await expect(reviewLine.getByRole("cell", { name: "USD 8.25", exact: true })).toBeVisible();
    await expect(page.getByText("Subtotal: USD 8.25")).toBeVisible();
    await expect(page.getByRole("button", { name: "Place order" })).toBeVisible();

    await page.getByRole("button", { name: "Place order" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("SO-");
    await expect(page.locator("main")).toContainText("Alpha Job Site");
    await expect(page.locator("main")).toContainText("USD 8.25");
    await expect(page.getByText(`PO number: ${poNumber}`)).toBeVisible();

    const orderId = page.url().split("/").pop()!;
    expect(orderId).toBeTruthy();
    const jobSiteId = await locationIdByName(page, "Alpha Job Site");
    const orderResponse = await page.request.get(`/v1/t/${NORTHLINE}/orders/${orderId}`);
    expect(orderResponse.ok()).toBeTruthy();
    const order = (await orderResponse.json()) as OrderBody;
    expect(order.location_id).toBe(jobSiteId);
    expect(order.subtotal_minor).toBe(825);
    expect(order.lines).toHaveLength(1);
    expect(order.lines[0]?.sku_snapshot).toBe("SHARED-100");
    expect(order.lines[0]?.unit_price_minor).toBe(825);
    expect(order.lines[0]?.line_total_minor).toBe(825);

    const listResponse = await page.request.get(`/v1/t/${NORTHLINE}/orders`);
    expect(listResponse.ok()).toBeTruthy();
    const listBody = (await listResponse.json()) as {
      items: Array<{ id: string; subtotal_minor?: number; location_id?: string }>;
    };
    const listed = listBody.items.find((item) => item.id === orderId);
    expect(listed, "placed order in orders list").toBeTruthy();

    const cleared = await getCart(page);
    expect(cleared.lines).toEqual([]);
    expect(cleared.locationId).toBeNull();
  });
});
