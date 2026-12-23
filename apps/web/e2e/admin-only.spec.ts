import { expect, test } from "@playwright/test";
import { RECURRING_FIXTURE as fixture } from "../../api/test/recurring-values";
import { signInThroughUi, uniqueEmail } from "./helpers";

test("the dashboard replaces the booking site but keeps the custom frontend API", async ({
  page,
  request,
}) => {
  for (const path of ["/", "/book/time", "/widget", "/portfolio", "/sign-up", "/account"]) {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status(), path).toBeGreaterThanOrEqual(300);
    expect(response.status(), path).toBeLessThan(400);
    expect(new URL(response.headers().location!, fixture.baseURL).pathname).toBe("/sign-in");
  }
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Staff access" })).toBeVisible();
  await expect(page.locator('a[href^="/book"], a[href^="/sign-up"]')).toHaveCount(0);
  const catalog = await request.get("/api/services");
  expect((await catalog.json()).services.length).toBeGreaterThan(0);
  const signup = await request.post("/api/auth/sign-up/email", {
    headers: { origin: fixture.baseURL },
    data: { name: "Custom client", email: uniqueEmail(), password: fixture.password },
  });
  expect(signup.ok()).toBe(true);
  expect((await signup.json()).user.role).toBe("client");
  await signInThroughUi(page, fixture.ownerEmail);
  await expect(page).toHaveURL(/\/admin\/calendar/);
  await page.goto("/");
  await expect(page).toHaveURL(/\/admin\/calendar/);
  await expect(page.getByRole("button", { name: "Add to calendar" })).toBeVisible();
});

test("a customer session can leave without entering the dashboard", async ({ page }) => {
  await signInThroughUi(page, fixture.clientEmail);
  const signOut = page.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeVisible();
  await page.goto("/admin/calendar");
  await expect(page).toHaveURL(/\/sign-in/);
  await signOut.click();
  await expect(signOut).toHaveCount(0);
  await expect(page.getByLabel("Email")).toBeVisible();
});

test("staff can change their theme without leaving the calendar", async ({ page }) => {
  await signInThroughUi(page, fixture.ownerEmail);
  const account = page.getByRole("button", { name: "Account and preferences" });
  const picker = page.getByRole("dialog", { name: "Theme" });
  const openTheme = async () => {
    await account.click();
    await page.getByRole("button", { name: "Theme", exact: true }).click();
    await expect(picker).toBeVisible();
  };
  await openTheme();
  await picker.getByRole("radio", { name: "Midnight" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-skin", "medianoche");
  await expect(page).toHaveURL(/\/admin\/calendar/);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-skin", "medianoche");
  await openTheme();
  await expect(picker.getByRole("radio", { name: "Midnight" })).toBeChecked();
  await picker.getByRole("radio", { name: "Nileo" }).click();
  await expect(page.locator("html")).not.toHaveAttribute("data-skin");
  await page.keyboard.press("Escape");
  await expect(picker).not.toBeVisible();
});

test("staff can open a direct link to the theme picker", async ({ page }) => {
  await signInThroughUi(page, fixture.ownerEmail);
  await expect(page).toHaveURL(/\/admin\/calendar/);
  await page.goto("/admin/calendar?panel=theme");
  const picker = page.getByRole("dialog", { name: "Theme" });
  await expect(picker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).not.toBeVisible();
  await expect(page).toHaveURL(/\/admin\/calendar$/);
});

test("owner can check merchant credentials without activating online payments", async ({
  page,
}) => {
  await signInThroughUi(page, fixture.ownerEmail);
  await expect(page).toHaveURL(/\/admin\/calendar/);
  await page.goto("/admin/settings?section=integrations");
  await expect(page.getByRole("heading", { name: "Payment gateways" })).toBeVisible();
  await page.getByRole("button", { name: "Set up Addon Payments" }).click();
  await page.getByLabel("Merchant ID", { exact: true }).fill("testmerchant");
  await page.getByLabel("Shared secret", { exact: true }).fill("testsecret");
  await page.getByRole("button", { name: "Check credentials" }).click();
  await expect(page.getByText(/Format checked/)).toBeVisible();
});

test("an owner can join the team without changing roles", async ({ page }) => {
  await signInThroughUi(page, fixture.ownerEmail);
  await expect(page).toHaveURL(/\/admin\/calendar/);
  await page.goto("/admin/staff");
  const before = await (await page.request.get("/api/me")).json();
  if (before.staffId) {
    await expect(page.getByRole("button", { name: "Create my calendar" })).toHaveCount(0);
    await expect(page.getByText("Test owner", { exact: true }).first()).toBeVisible();
    return;
  }
  await page.getByRole("button", { name: "Create my calendar" }).click({ timeout: 5000 });
  await page.getByLabel("My calendar name").fill("Test owner");
  await page.getByRole("button", { name: "Join the team" }).click();
  await expect(page).toHaveURL(/member=/);
  const me = await (await page.request.get("/api/me")).json();
  expect(me.user.role).toBe("owner");
  expect(me.staffId).toBeTruthy();
});

test("the themed picker distinguishes the selection and supports keyboard navigation", async ({
  page,
}) => {
  await signInThroughUi(page, fixture.ownerEmail);
  await expect(page).toHaveURL(/\/admin\/calendar/);
  await page.emulateMedia({
    colorScheme: test.info().project.name === "desktop" ? "dark" : "light",
  });
  await page.goto("/admin/settings?section=integrations");
  await page.getByRole("button", { name: "Set up Addon Payments" }).click();
  const field = page.getByRole("combobox", { name: "Environment" });
  await expect(field).toHaveCSS("appearance", "base-select");
  await field.click();
  await expect(page.locator("select:open")).toHaveCount(1);
  const selected = field.locator("option:checked");
  await expect(selected).toHaveText("Test");
  await expect(selected).toHaveCSS("font-weight", "700");
  await expect(selected).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(field.locator("option:not(:checked)")).toHaveCSS("font-weight", "500");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(field).toHaveValue("live");
  await expect(page.locator("select:open")).toHaveCount(0);
  await expect(field).toBeFocused();
  await field.click();
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue("live");
});
