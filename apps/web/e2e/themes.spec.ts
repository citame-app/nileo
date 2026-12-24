import { expect, test } from "@playwright/test";
import { expectNoHorizontalScroll, signInAs } from "./admin-helpers";
import { createClient, expectNoSeriousA11yViolations } from "./helpers";

const THEMES = [
  { id: "salvia", name: "Sage", mode: "light" },
  { id: "arena", name: "Sand", mode: "light" },
  { id: "medianoche", name: "Midnight", mode: "dark" },
  { id: "carbon", name: "Charcoal gold", mode: "dark" },
] as const;

test("each theme applies, survives a reload and stays accessible", async ({
  page,
  request,
  baseURL,
}, info) => {
  test.setTimeout(120_000);
  const client = await createClient(request, baseURL as string);
  await signInAs(page, client.email, "/account/profile");
  const html = page.locator("html");
  await expect(html).not.toHaveAttribute("data-skin");

  for (const theme of THEMES) {
    await page.getByRole("radio", { name: theme.name }).check();
    await expect(html).toHaveAttribute("data-skin", theme.id);
    await page.reload();
    // Server-rendered: the attribute is there before any script runs again.
    await expect(html).toHaveAttribute("data-skin", theme.id);
    await expect(html).toHaveAttribute("data-theme", theme.mode);
    await expect(page.getByRole("radio", { name: theme.name })).toBeChecked();
    await expect(page.getByRole("button", { name: /Switch to (dark|light) mode/ })).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await expectNoSeriousA11yViolations(page, `profile in ${theme.id}`);
    await page.screenshot({ path: info.outputPath(`profile-${theme.id}.png`), fullPage: true });
    await page.goto("/");
    await expectNoSeriousA11yViolations(page, `home in ${theme.id}`);
    await page.screenshot({ path: info.outputPath(`home-${theme.id}.png`) });
    await page.goto("/account/profile");
  }

  await page.getByRole("radio", { name: "Nileo" }).check();
  await expect(html).not.toHaveAttribute("data-skin");
});
