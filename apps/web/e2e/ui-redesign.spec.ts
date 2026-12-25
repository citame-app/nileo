import { expect, type Page, test } from "@playwright/test";
import { RECURRING_FIXTURE as fixture } from "../../api/test/recurring-values";
import { expectNoHorizontalScroll } from "./admin-helpers";
import {
  expectNoSeriousA11yViolations,
  pickFirstTime,
  pickProfessional,
  signInThroughUi,
  startBooking,
} from "./helpers";

// Paths explored in the running application before authoring these regressions.
const adminPaths = [
  "/admin/calendar",
  "/admin/clients",
  "/admin/services",
  "/admin/staff",
  "/admin/commerce",
  "/admin/reports",
  "/admin/waitlist",
  "/admin/reputation",
  "/admin/marketing",
  "/admin/settings",
];

test("the home menu finds accented treatments and opens the selected service's times", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator(".salon-hero-action").getByRole("link", { name: "See services" }).click();
  const search = page.getByRole("searchbox", { name: "Search services" });
  await search.fill("coloracion");
  await expect(page.locator(".service-menu-row")).toHaveCount(1);
  await expect(page.locator(".service-menu-row")).toContainText("Coloración");
  await search.fill("missing-treatment");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(search).toHaveValue("");
  await page.getByRole("link", { name: /Corte de pelo/ }).click();
  await expect(page.locator('[data-booking-step="time"]')).toBeVisible();
  expect(new URL(page.url()).searchParams.get("services")).toBe(fixture.haircut);
});

/** Follow the real workspace links: full reloads would reconnect SSE on every section. */
async function openAdminSection(page: Page, path: string) {
  const sidebar = page.getByRole("navigation", { name: "Dashboard sections", exact: true });
  const bar = page.getByRole("navigation", { name: "Dashboard sections (mobile)", exact: true });
  // isVisible() does not wait: let the workspace render one of its navigations before choosing.
  await expect(sidebar.or(bar).first()).toBeVisible();
  if (await sidebar.isVisible()) {
    await sidebar.locator(`a[href="${path}"]`).click();
  } else {
    const link = bar.locator(`a[href="${path}"]`);
    if (await link.count()) await link.click();
    else {
      await bar.getByRole("button", { name: "More", exact: true }).click();
      await page
        .getByRole("dialog", { name: "More", exact: true })
        .locator(`a[href="${path}"]`)
        .click();
    }
  }
  await expect(page).toHaveURL((url) => url.pathname.replace(/\/$/, "") === path);
}
for (const scheme of ["light", "dark"] as const)
  test.describe(`redesigned UI — ${scheme}`, () => {
    test.use({ colorScheme: scheme });
    test("public navigation, editorial assets and forms work across breakpoints", async ({
      page,
    }, info) => {
      test.setTimeout(150000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      const widths = info.project.name === "mobile" ? [320, 390] : [768, 1024, 1440];
      for (const width of widths) {
        await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
        for (const path of [
          "/",
          "/portfolio",
          "/reviews",
          "/sign-in",
          "/sign-up",
          "/forgot-password",
        ]) {
          await page.goto(path);
          await expect(page.locator("main h1")).toBeVisible();
          await expectNoHorizontalScroll(page);
          if (path === "/") {
            const discovery = page.getByRole("navigation", { name: "See services" });
            await expect(discovery.getByRole("link", { name: "Portfolio" })).toBeVisible();
            await expect(discovery.getByRole("link", { name: "Reviews" })).toBeVisible();
            await expect(page.locator('[data-moment-mounted="1"]')).toHaveCount(1);
            expect(
              await page
                .locator(".salon-hero img")
                .evaluate((img) => (img as HTMLImageElement).naturalWidth),
            ).toBeGreaterThan(0);
          }
        }
      }
      await page.goto("/");
      await page.keyboard.press("Tab");
      const skip = page.getByRole("link", { name: "Skip to main content" });
      await expect(skip).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator("main")).toBeFocused();
      await page.goto("/sign-in");
      await expectNoSeriousA11yViolations(page, `auth ${scheme}`);
      // Native transparent radios expose their visible focus ring on the associated label.
      await page.keyboard.press("Tab");
      for (const language of ["English", "Español"]) {
        const radio = page.getByRole("radio", { name: language, exact: true });
        await radio.focus();
        const id = await radio.getAttribute("id");
        await expect(page.locator(`label[for="${id}"]`)).toHaveCSS("outline-style", "solid");
        await expect(page.locator(`label[for="${id}"]`)).toHaveCSS("outline-width", "3px");
      }
      expect(errors).toEqual([]);
    });

    test("all owner sections keep one current destination and settings drafts survive section navigation", async ({
      page,
    }, info) => {
      test.setTimeout(180000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await signInThroughUi(page, fixture.ownerEmail);
      await expect(page).toHaveURL(/\/admin\/calendar$/);
      for (const path of adminPaths) {
        await openAdminSection(page, path);
        await expect(page.locator("main h1")).toBeVisible();
        const sidebar = page.getByRole("navigation", { name: "Dashboard sections", exact: true });
        const navigation = (await sidebar.isVisible())
          ? sidebar
          : page.getByRole("navigation", { name: "Dashboard sections (mobile)", exact: true });
        await expect(navigation.locator('[aria-current="page"]')).toHaveCount(1);
        await expect(page.locator(".site-header")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Account and preferences" })).toBeVisible();
        const widths = info.project.name === "mobile" ? [320, 390] : [768, 820, 1024, 1440];
        for (const width of widths) {
          await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
          await expectNoHorizontalScroll(page);
          const heading = page.locator("main h1");
          await expect(heading).toHaveCSS("font-family", /Nunito Sans/);
          // The words, not the box: on phones the title is a full row padded clear of the tools.
          const title = await heading.evaluate((node) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            const { x, width } = range.getBoundingClientRect();
            return { x, width };
          });
          const tools = await page.locator(".admin-account-tools").boundingBox();
          expect(tools).not.toBeNull();
          if (!tools) throw new Error(`Missing workspace header on ${path}`);
          expect(title.x + title.width).toBeLessThanOrEqual(tools.x);
          if (width >= 768) {
            await expect(page.locator(".admin-sidebar")).toHaveCSS("width", "84px");
          }
        }
        await expectNoHorizontalScroll(page);
        if (path === "/admin/commerce") {
          // CSS decorations must never become part of a destination's accessible name.
          const sections = page.getByRole("navigation", { name: "Sales & register", exact: true });
          for (const name of ["Inventory", "Gifts and passes"]) {
            if (info.project.name === "mobile")
              await expect(sections.getByRole("option", { name, exact: true })).toBeAttached();
            else await expect(sections.getByRole("button", { name, exact: true })).toBeVisible();
          }
        }
        await expectNoSeriousA11yViolations(page, `${path} ${scheme}`);
      }
      // Settings opens on an index of cards; every section has a link back to it.
      const openSettings = async (title: string) => {
        const back = page.getByRole("link", { name: "All settings", exact: true });
        if (await back.isVisible()) await back.click();
        await page
          .locator("main")
          .getByRole("link", { name: new RegExp(`^${title}`) })
          .click();
        await expect(
          page.getByRole("heading", { level: 2, name: title, exact: true }),
        ).toBeVisible();
      };
      const name = page.getByLabel("Salon name", { exact: true });
      await openSettings("Business settings");
      const original = await name.inputValue();
      await name.fill("Unsaved design review");
      await openSettings("Forms and consent");
      await openSettings("Business settings");
      await expect(name).toHaveValue("Unsaved design review");
      await name.fill(original);
      expect(errors).toEqual([]);
    });

    test("booking, confirmation and customer account retain the complete workflow", async ({
      page,
    }) => {
      test.setTimeout(180000);
      await signInThroughUi(page, fixture.clientEmail);
      await expect(page).toHaveURL(/\/account$/);
      await startBooking(page);
      await expectNoHorizontalScroll(page);
      await pickProfessional(page, "Any available professional");
      await pickFirstTime(page);
      await expectNoSeriousA11yViolations(page, `time ${scheme}`);
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Confirm booking", exact: true }),
      ).toBeVisible();
      await expectNoHorizontalScroll(page);
      await page.getByRole("button", { name: "Confirm booking", exact: true }).click();
      await expect(page.getByRole("heading", { name: "You're booked", exact: true })).toBeVisible();
      await page.getByRole("link", { name: "Manage appointment", exact: true }).click();
      await expect(page.getByRole("article").first()).toBeVisible();
      for (const path of [
        "/account",
        "/account/profile",
        "/account/notifications",
        "/account/reviews",
        "/account/rewards",
        "/account/waitlist",
      ]) {
        await page.goto(path);
        await expect(page.locator("main h1")).toBeVisible();
        await expectNoHorizontalScroll(page);
        await expectNoSeriousA11yViolations(page, `${path} ${scheme}`);
      }
    });
  });
