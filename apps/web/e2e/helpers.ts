import AxeBuilder from "@axe-core/playwright";
import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { firstLink, pathOf, waitForMail } from "./mail";

export const SERVICES = {
  haircut: "Corte de pelo",
  blowDry: "Secado",
  manicure: "Manicura",
} as const;

let counter = 0;
export function uniqueEmail(label = "user"): string {
  counter += 1;
  return `${label}-${Date.now()}-${counter}@example.com`;
}

export const PASSWORD = "correct horse battery staple";

/**
 * Creates a client through the public sign-up endpoint and confirms the address the way a person
 * would: by opening the emailed link. Verification signs the request context in, so callers
 * that need a session (parallel booking contexts) have one; UI flows sign in again as usual.
 */
export async function createClient(
  request: APIRequestContext,
  baseURL: string,
  options: { name?: string; email?: string } = {},
) {
  const email = options.email ?? uniqueEmail();
  const response = await request.post("/api/auth/sign-up/email", {
    headers: { origin: new URL(baseURL).origin },
    data: {
      email,
      name: options.name ?? "E2E Client",
      password: PASSWORD,
      callbackURL: "/verify-email?next=%2Faccount",
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const mail = await waitForMail(email, { subject: /confirm/i });
  const verified = await request.get(pathOf(firstLink(mail)), {
    headers: { origin: new URL(baseURL).origin },
  });
  expect(verified.ok(), await verified.text()).toBe(true);
  return { email, name: options.name ?? "E2E Client" };
}

/** Signs in through the UI so cookies, redirects and the session refresh are all exercised. */
export async function signInThroughUi(
  page: Page,
  email: string,
  redirect?: string,
  password = PASSWORD,
) {
  await page.goto(redirect ? `/sign-in?redirect=${encodeURIComponent(redirect)}` : "/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/** Adopts the session of a freshly created client in this page's browser context. */
export async function signedInContext(page: Page, email: string) {
  await signInThroughUi(page, email);
  await expect(page).toHaveURL(/\/account$/);
}

/** Fails on serious or critical accessibility violations and prints what they are. */
export async function expectNoSeriousA11yViolations(page: Page, context = "") {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
    .analyze();
  const blocking = results.violations.filter(
    (violation) => violation.impact === "serious" || violation.impact === "critical",
  );
  const summary = blocking.map(
    (v) =>
      `${v.id} (${v.impact}): ${v.help}\n  ${v.nodes
        .slice(0, 3)
        .map((n) => `${n.target.join(" ")} ${n.html} ${n.failureSummary ?? ""}`)
        .join("\n  ")}`,
  );
  if (blocking.length)
    console.error(
      "Accessibility details",
      JSON.stringify(
        blocking.map((v) => ({
          id: v.id,
          nodes: v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary })),
        })),
      ),
    );
  expect(summary, `axe violations ${context}`.trim()).toEqual([]);
}

/** Opens the booking flow with a service preselected and walks to the time step. */
/**
 * Services → time. When someone can do every picked service the flow goes straight to the time
 * step with "any available professional"; otherwise it stops on the professional page.
 */
export async function startBooking(page: Page, service: string = SERVICES.haircut) {
  await page.goto("/book");
  await page.getByRole("checkbox", { name: new RegExp(service) }).check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/book\/(time|professional)/);
}

/**
 * Chooses who does the work. On the time step that is the inline "Professional" select; the
 * full professional page (several professionals, bios) still uses radios and a Continue button.
 */
export async function pickProfessional(page: Page, name: string | RegExp) {
  await expect(page).toHaveURL(/\/book\/(time|professional)/);
  if (new URL(page.url()).pathname === "/book/time") {
    const select = page.getByRole("main").getByLabel("Professional", { exact: true });
    // The options arrive with the team list, after "Any professional": wait for the one asked for.
    let label: string | undefined;
    await expect
      .poll(
        async () => {
          const options = await select.locator("option").allTextContents();
          label = options.find((text) =>
            typeof name === "string" ? text.trim() === name : name.test(text),
          );
          return label !== undefined;
        },
        { message: `a professional option matching ${name}` },
      )
      .toBe(true);
    if (label === undefined) throw new Error(`no professional option matches ${name}`);
    await select.selectOption({ label: label.trim() });
  } else {
    await page.getByRole("radio", { name }).check();
    await page.getByRole("button", { name: "Continue" }).click();
  }
  await expect(page).toHaveURL(/\/book\/time/);
}

/** Picks the first offered time on the next available day. Returns its label. */
export async function pickFirstTime(page: Page): Promise<string> {
  const first = page.getByRole("main").locator('input[type="radio"][name="slot"]').first();
  await expect(first).toBeVisible();
  const id = await first.getAttribute("id");
  const label = (await page.locator(`label[for="${id}"]`).textContent())?.trim() ?? "";
  await first.check();
  return label;
}

/** Admin preferences live in the account popover; public pages keep the language control visible. */
export async function switchLocale(page: Page, label: "Español" | "English") {
  const radio = page.getByRole("radio", { name: label, exact: true });
  const inMenu = !(await radio.isVisible());
  if (inMenu)
    await page
      .getByRole("button", { name: /^(Account and preferences|Cuenta y preferencias)$/ })
      .click();
  await radio.check();
  if (inMenu) await page.keyboard.press("Escape");
}

/** Opens a folded report card (Informes) by its heading; leaves an open one as it is. */
export async function openReport(page: Page, name: string) {
  const details = page
    .locator("details")
    .filter({ has: page.getByRole("heading", { name, exact: true }) })
    .first();
  if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open)))
    await details.locator("summary").click();
}
