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
