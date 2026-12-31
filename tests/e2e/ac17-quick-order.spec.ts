import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NORTHLINE,
  USERS,
  clearCart,
  expect,
  signIn,
  test,
} from "./helpers";

test.describe("AC-17 quick order and cart UOM reprice", () => {
  test("typed rows, paste, and CSV add only valid lines; cart UOM change re-prices", async ({
    page,
  }) => {
    await signIn(page, NORTHLINE, USERS.northlineBuyer);
    await clearCart(page, NORTHLINE);

    await page.goto(`/t/${NORTHLINE}/quick-order`);
    await expect(page.getByRole("heading", { name: "Quick order" })).toBeVisible();
    await page.getByLabel("Part number 1", { exact: true }).fill("NO-009");
    await page.getByLabel("Quantity 1", { exact: true }).fill("2");
    await page.getByLabel("UOM 1", { exact: true }).fill("EA");
    await page.getByLabel("Part number 2", { exact: true }).fill("NOT-A-PART");
    await page.getByLabel("Quantity 2", { exact: true }).fill("1");
    await page.getByLabel("UOM 2", { exact: true }).fill("EA");
    await page.getByLabel("Part number 3", { exact: true }).fill("NO-010");
    await page.getByLabel("Quantity 3", { exact: true }).fill("abc");
    await page.getByLabel("UOM 3", { exact: true }).fill("EA");
    await page.getByRole("button", { name: "Preview", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Quick order preview" })).toBeVisible();
    const preview = page.locator("main table");
    await expect(preview.getByRole("row", { name: /NO-009/ })).toContainText("ok");
    await expect(preview.getByRole("row", { name: /NOT-A-PART/ })).toContainText(
      "unknown_part_number",
    );
    await expect(preview.getByRole("row", { name: /NO-010/ })).toContainText("invalid_quantity");
    await page.getByRole("button", { name: "Add valid rows to cart" }).click();
    await expect(page.getByRole("heading", { name: "Cart" })).toBeVisible();
    await expect(page.locator("main table").getByText("NO-009")).toBeVisible();
    await expect(page.locator("main table").getByText("NOT-A-PART")).toHaveCount(0);
    await expect(page.locator("main table").getByText("NO-010")).toHaveCount(0);
    await expect(page.locator("main").getByText("USD 12.25 · List price")).toBeVisible();

    await page.goto(`/t/${NORTHLINE}/quick-order`);
    await page.getByLabel("Bulk paste").fill("NO-011,1,EA\nBADSKU,1,EA");
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(page.getByRole("row", { name: /NO-011/ })).toContainText("ok");
    await expect(page.getByRole("row", { name: /BADSKU/ })).toContainText("unknown_part_number");
    await page.getByRole("button", { name: "Add valid rows to cart" }).click();
    await expect(page.locator("main table").getByText("NO-011")).toBeVisible();
    await expect(page.locator("main table").getByText("BADSKU")).toHaveCount(0);

    const csvPath = join(tmpdir(), "foundry-e2e-quick-order.csv");
    writeFileSync(csvPath, "part_number,quantity,uom\nNO-012,3,EA\nNOPE,1,EA\n", "utf8");
    await page.goto(`/t/${NORTHLINE}/quick-order`);
    await page.getByLabel("CSV upload").setInputFiles(csvPath);
    await page.getByRole("button", { name: "Preview CSV" }).click();
    await expect(page.getByRole("row", { name: /NO-012/ })).toContainText("ok");
    await expect(page.getByRole("row", { name: /NOPE/ })).toContainText("unknown_part_number");
    await page.getByRole("button", { name: "Add valid rows to cart" }).click();
    await expect(page.locator("main table").getByText("NO-012")).toBeVisible();
    await expect(page.locator("main table").getByText("NOPE")).toHaveCount(0);

    const line = page.locator("main table tbody tr").filter({ hasText: "NO-009" });
    await expect(line.getByText("USD 12.25 · List price")).toBeVisible();
    await line.getByLabel("UOM").selectOption("BX");
    await line.getByRole("button", { name: "Update" }).click();
    const updated = page.locator("main table tbody tr").filter({ hasText: "NO-009" });
    await expect(updated.getByLabel("UOM")).toHaveValue("BX");
    await expect(updated.getByText("USD 1102.50 · List price")).toBeVisible();
    await expect(updated.getByText("200 EA")).toBeVisible();
  });
});
