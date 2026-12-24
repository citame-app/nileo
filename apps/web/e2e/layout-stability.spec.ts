import { expect, type Page, test } from "@playwright/test";
import { OWNER_EMAIL, signInAs } from "./admin-helpers";
import { createClient, signedInContext } from "./helpers";

/**
 * Nothing already on screen may jump while data arrives, a tab changes or a page is opened. The
 * API is slowed so loading states are really painted, and scrollbars are shown because a
 * scrollbar that appears shifts the whole page sideways. Shifts right after a click count too:
 * the browser excuses them, people do not.
 */
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

// Well under the 0.1 "good" CLS line: a visible jump of any block scores more than this.
const LIMIT = 0.03;

async function prepare(page: Page) {
  await page.route("**/api/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue().catch(() => {});
  });
  await page.addInitScript(() => {
    const shifts: { value: number; node: string }[] = [];
    Object.assign(window, { __shifts: shifts });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as {
        value: number;
        sources: { node: Node | null }[];
      }[]) {
        const node = entry.sources[0]?.node;
        const element = node instanceof Element ? node : node?.parentElement;
        shifts.push({
          value: entry.value,
          node: `${element?.tagName} ${element?.className} ${element?.textContent?.slice(0, 40)}`,
        });
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
}

async function expectStable(page: Page, what: string) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(900);
  const shifts = await page.evaluate(() =>
    (window as unknown as { __shifts: { value: number; node: string }[] }).__shifts.splice(0),
  );
  const total = shifts.reduce((sum, shift) => sum + shift.value, 0);
  const worst = shifts.sort((a, b) => b.value - a.value).slice(0, 2);
  expect.soft(total, `${what}: ${JSON.stringify(worst)}`).toBeLessThan(LIMIT);
}

async function load(page: Page, path: string) {
  await page.goto(path);
  await expectStable(page, `load ${path}`);
}

test("public and booking pages do not jump", async ({ page }) => {
  await prepare(page);
  for (const path of ["/", "/book", "/portfolio", "/reviews", "/sign-in", "/sign-up"])
    await load(page, path);

  await load(page, "/");
  await page.getByRole("link", { name: /book/i }).filter({ visible: true }).first().click();
  await expectStable(page, "home to booking");
  await page
    .getByRole("checkbox", { name: /Corte de pelo/ })
    .first()
    .check();
  await expectStable(page, "pick a service");
  await page
    .getByRole("button", { name: "Continue", exact: true })
    .filter({ visible: true })
    .click();
  await expectStable(page, "continue to professional");
});

test("account pages do not jump", async ({ page, request, baseURL }) => {
  const client = await createClient(request, baseURL as string);
  await signedInContext(page, client.email);
  await prepare(page);
  for (const path of [
    "/account",
    "/account/notifications",
    "/account/rewards",
    "/account/waitlist",
    "/account/reviews",
    "/account/profile",
  ])
    await load(page, path);
});

test("the dashboard does not jump on load, navigation or tab changes", async ({ page }) => {
  test.setTimeout(150_000);
  await signInAs(page, OWNER_EMAIL, "/admin/calendar");
  await prepare(page);
  for (const path of ["/admin/staff", "/admin/commerce", "/admin/reputation", "/admin/services"])
    await load(page, path);

  await load(page, "/admin/calendar");
  await page.locator('a[href^="/admin/clients"]').filter({ visible: true }).first().click();
  await expectStable(page, "calendar to clients");

  for (const [path, names] of [
    ["/admin/services", ["Combinations", "Processing time", "Catalog"]],
    ["/admin/reputation", ["Request reviews", "Portfolio", "Booking entry", "Social creative"]],
  ] as const) {
    await load(page, path);
    for (const name of names) {
      const tab = page.getByRole("tab", { name, exact: true });
      if (!(await tab.count())) continue;
      await tab.click();
      await expectStable(page, `${path} tab ${name}`);
    }
  }
});
