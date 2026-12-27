import { expect, type Page } from "@playwright/test";

/** Opens a section of "Sales & register": tabs on wide screens, one select on phones. */
export async function openCommerceSection(page: Page, name: string) {
  const sections = page.getByRole("navigation", { name: "Sales & register", exact: true });
  const tab = sections.getByRole("button", { name, exact: true });
  const select = sections.getByRole("combobox", { name: "Sales & register", exact: true });
  await expect(tab.or(select).filter({ visible: true }).first()).toBeVisible();
  if (await select.isVisible()) await select.selectOption({ label: name });
  else await tab.click();
}

/** Phones keep the receipt behind the bar at the bottom; wide screens always show it. */
export async function openBasket(page: Page) {
  const basket = page.getByRole("complementary", { name: "Current receipt", exact: true });
  const bar = page.locator(".pos-mobile-basket");
  await expect(basket.or(bar).filter({ visible: true }).first()).toBeVisible();
  if (!(await basket.isVisible())) await bar.click();
  await expect(basket).toBeVisible();
}

export async function closeBasket(page: Page) {
  const close = page
    .getByRole("complementary", { name: "Current receipt", exact: true })
    .getByRole("button", { name: "Close panel", exact: true });
  if (await close.isVisible()) await close.click();
}

export async function addCustomItem(page: Page, description: string, amount: string) {
  await page.getByRole("button", { name: "Custom amount", exact: true }).click();
  await page.getByLabel("Item or service", { exact: true }).fill(description);
  await page.getByLabel("Amount (EUR)", { exact: true }).fill(amount);
  await page.getByRole("button", { name: "Add to receipt", exact: true }).click();
}

export async function addCatalogProduct(page: Page, name: string, search: string) {
  await page.getByRole("button", { name: "Products", exact: true }).click();
  await page.getByLabel("Search items or scan a barcode", { exact: true }).fill(search);
  await page
    .getByRole("button")
    .filter({ has: page.getByText(name, { exact: true }) })
    .click();
}

export async function reviewReceipt(page: Page) {
  await openBasket(page);
  await page.getByRole("button", { name: "Select payment method", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Receipt", exact: true })).toBeVisible();
}

export async function closeReceipt(page: Page) {
  await page
    .getByRole("dialog", { name: "Receipt", exact: true })
    .getByRole("button", { name: "Close panel", exact: true })
    .click();
}
