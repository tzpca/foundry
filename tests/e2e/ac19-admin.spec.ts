import {
  NORTHLINE,
  USERS,
  expect,
  newUserPassword,
  signIn,
  signOut,
  skuIdByCode,
  test,
  tinyPdf,
} from "./helpers";

test.describe("AC-19 distributor admin, staff read-only, buyer denial", () => {
  test("admin manages accounts, catalog, pricing, and documents; staff cannot edit; buyers cannot open admin", async ({
    page,
  }) => {
    const stamp = Date.now();
    const accountNumber = `Q${String(stamp).slice(-6)}`;
    const companyName = `QA Example Company ${stamp}`;
    const buyerEmail = `qa.buyer.${stamp}@northline.example.com`;
    const skuCode = `QA-${String(stamp).slice(-6)}`;

    await signIn(page, NORTHLINE, USERS.northlineAdmin);
    await page.goto(`/t/${NORTHLINE}/admin/companies`);
    await page.getByLabel("Account number").fill(accountNumber);
    await page.getByLabel("Name").fill(companyName);
    await page.getByRole("button", { name: "Create company" }).click();
    await expect(page.getByRole("link", { name: accountNumber })).toBeVisible();
    await page.getByRole("link", { name: accountNumber }).click();
    await expect(page.getByRole("heading", { name: companyName })).toBeVisible();
    const companyUrl = page.url();
    const companyId = companyUrl.split("/").pop()!;

    const locationForm = page.locator("main form").filter({
      has: page.getByRole("button", { name: "Add location" }),
    });
    await locationForm.getByLabel("Kind").selectOption("branch");
    await locationForm.getByLabel("Code", { exact: true }).fill("QA1");
    await locationForm.getByLabel("Name").fill("QA Branch");
    await locationForm.getByLabel("Address").fill("100 Example Industrial Way");
    await locationForm.getByLabel("City").fill("Sample City");
    await locationForm.getByLabel("Region").fill("EX");
    await locationForm.getByLabel("Postal code").fill("00000");
    await locationForm.getByLabel("Country").fill("US");
    await locationForm.getByRole("button", { name: "Add location" }).click();
    await expect(page.getByText("QA1 · QA Branch · branch")).toBeVisible();

    await page.goto(`/t/${NORTHLINE}/admin/users`);
    const createUserForm = page.locator("main form").filter({
      has: page.getByRole("button", { name: "Create user" }),
    });
    await createUserForm.getByLabel("Email").fill(buyerEmail);
    await createUserForm.getByLabel("Display name").fill("QA Buyer");
    await createUserForm.getByLabel("Password", { exact: true }).fill(newUserPassword());
    await createUserForm.getByLabel("Role").selectOption("buyer");
    await createUserForm.getByLabel("Company").selectOption({ label: companyName });
    await createUserForm.getByRole("button", { name: "Create user" }).click();
    await expect(page.getByRole("cell", { name: buyerEmail })).toBeVisible();

    await page.goto(`/t/${NORTHLINE}/admin/catalog`);
    await page.getByLabel("SKU", { exact: true }).fill(skuCode);
    await page.getByLabel("Name").fill("QA catalog bolt");
    await page.getByLabel("Description").fill("Fictional QA catalog item");
    await page.getByLabel("Manufacturer", { exact: true }).fill("Example Fastener Co");
    await page.getByLabel("Manufacturer PN").fill(`MFG-${skuCode}`);
    await page.getByRole("button", { name: "Create SKU" }).click();
    await page.getByRole("link", { name: skuCode, exact: true }).click();
    await page.getByLabel("Name").fill("QA catalog bolt edited");
    await page.getByRole("button", { name: "Save SKU" }).click();
    await expect(page.getByLabel("Name")).toHaveValue("QA catalog bolt edited");

    await page.getByLabel("UOM").fill("BX");
    await page.getByLabel("Factor to base (thousandths)").fill("100000");
    await page.getByRole("button", { name: "Save UOM" }).click();
    await expect(page.getByRole("button", { name: "Save UOM" })).toBeVisible();

    const attributeForm = page.locator("main form").filter({
      has: page.getByRole("button", { name: "Save attribute" }),
    });
    await expect(attributeForm.getByLabel("Attribute")).toBeVisible();
    await attributeForm.getByLabel("Attribute").selectOption({ label: "Material" });
    await attributeForm.getByLabel("Text value").fill("brass");
    await attributeForm.getByRole("button", { name: "Save attribute" }).click();
    await expect(page.locator("main").getByText("Material: brass")).toBeVisible();

    await attributeForm.getByLabel("Attribute").selectOption({ label: "Material" });
    await attributeForm.getByLabel("Text value").fill("steel");
    await attributeForm.getByRole("button", { name: "Save attribute" }).click();
    await expect(page.locator("main").getByText("Material: steel")).toBeVisible();
    await expect(page.locator("main").getByText("Material: brass")).toHaveCount(0);

    const skuId = await skuIdByCode(page, NORTHLINE, skuCode);
    await page.goto(`/t/${NORTHLINE}/catalog/${skuId}`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(skuCode);
    await expect(page.locator("main").getByRole("heading", { name: "Attributes" })).toBeVisible();
    await expect(page.locator("main").getByText("Material: steel")).toBeVisible();
    await page.goto(`/t/${NORTHLINE}/admin/pricing`);
    await page.getByLabel("Name").fill(`QA contract ${stamp}`);
    await page.getByLabel("Kind").selectOption("contract");
    await page.getByLabel("Company ID").fill(companyId);
    await page.getByLabel("Effective from").fill("2020-01-01");
    await page.getByRole("button", { name: "Create price list" }).click();
    const priceRow = page.locator("main table tbody tr").filter({ hasText: `QA contract ${stamp}` });
    await expect(priceRow).toBeVisible();
    const priceListId = (await priceRow.locator("td").first().innerText()).trim();
    await page.getByLabel("Price list ID").fill(priceListId);
    await page.getByLabel("SKU ID").fill(skuId);
    await page.getByLabel("UOM").fill("EA");
    await page.getByLabel("Min qty (thousandths)").fill("1000");
    await page.getByLabel("Unit price (minor units)").fill("777");
    await page.getByRole("button", { name: "Add item" }).click();
    await expect(page.getByRole("heading", { name: "Pricing" })).toBeVisible();

    await page.goto(`/t/${NORTHLINE}/admin/catalog`);
    await page.getByRole("link", { name: skuCode, exact: true }).click();
    const documentForm = page.locator("main form").filter({
      has: page.getByRole("button", { name: "Upload document" }),
    });
    await documentForm.getByLabel("Title").fill("QA spec sheet");
    await documentForm.getByLabel("Kind").selectOption("spec_sheet");
    await documentForm.getByLabel("File").setInputFiles({
      name: "qa-spec.pdf",
      mimeType: "application/pdf",
      buffer: tinyPdf(),
    });
    await documentForm.getByRole("button", { name: "Upload document" }).click();
    await expect(page.getByRole("heading", { name: skuCode })).toBeVisible();

    await page.goto(`/t/${NORTHLINE}/admin/orders`);
    await expect(page.getByRole("heading", { name: "Orders" })).toBeVisible();
    await expect(page.locator("main").getByRole("link", { name: /SO-/ }).first()).toBeVisible();
    await page.goto(`/t/${NORTHLINE}/admin/rfqs`);
    await expect(page.getByRole("heading", { name: "RFQs" })).toBeVisible();
    await expect(page.locator("main").getByRole("link", { name: /RFQ-/ }).first()).toBeVisible();

    await signOut(page);
    await signIn(page, NORTHLINE, USERS.northlineStaff);
    await page.goto(`/t/${NORTHLINE}/admin/companies`);
    await expect(page.getByText("Read-only")).toBeVisible();
    await expect(page.getByRole("button", { name: "Create company" })).toHaveCount(0);
    await page.goto(`/t/${NORTHLINE}/admin/catalog`);
    await expect(page.getByRole("button", { name: "Create SKU" })).toHaveCount(0);
    await page.goto(`/t/${NORTHLINE}/admin/pricing`);
    await expect(page.getByRole("button", { name: "Create price list" })).toHaveCount(0);

    const staffMe = await page.request.get(`/v1/t/${NORTHLINE}/auth/me`);
    const staffBody = (await staffMe.json()) as { csrfToken: string };
    const staffWrite = await page.request.post(`/v1/t/${NORTHLINE}/admin/companies`, {
      headers: { "X-CSRF-Token": staffBody.csrfToken },
      data: { accountNumber: "NOPE-1", name: "Staff must not create" },
    });
    expect(staffWrite.status()).toBe(403);

    await signOut(page);
    await signIn(page, NORTHLINE, USERS.northlineBuyer);
    const adminResponse = await page.goto(`/t/${NORTHLINE}/admin`);
    expect(adminResponse?.status()).toBe(403);
    await expect(page.getByRole("heading", { name: "Forbidden" })).toBeVisible();
    const companiesResponse = await page.goto(`/t/${NORTHLINE}/admin/companies`);
    expect(companiesResponse?.status()).toBe(403);
  });
});
