import { expect, type Page, test } from "@playwright/test";
const shop = "http://127.0.0.1:4391";
const nileo = "http://127.0.0.1:4392";
const control = "http://127.0.0.1:4390";
const headers = { "x-fixture-key": process.env.BOOKING_FIXTURE_KEY! };
async function visit(page: Page) {
  await page.clock.setFixedTime(new Date("2026-03-02T12:00:00Z"));
  await page.context().addCookies([{ name: "private", value: "first-party", url: nileo }]);
  await page.goto(shop + (test.info().project.name === "mobile" ? "/browser" : "/"));
  await expect(page.getByText("Studio demo")).toBeVisible();
  await expect(page.getByRole("button", { name: /Haircut/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}
async function review(page: Page, time: string) {
  await visit(page);
  const widget = page.locator("nileo-booking");
  await widget.getByRole("button", { name: /Haircut/ }).click();
  await widget.getByRole("radio", { name: "Ana" }).click();
  await expect(widget.getByRole("radio", { name: "Ana" })).toHaveCSS(
    "background-color",
    "rgb(96, 63, 121)",
  );
  await widget.locator("input[type=date]").fill("2026-03-09");
  await widget.getByRole("button", { name: time, exact: true }).click();
  await widget.getByLabel("Name", { exact: true }).fill("Booking visitor");
  const email = crypto.randomUUID() + "@example.test";
  await widget.getByLabel("Email", { exact: true }).fill(email);
  await widget.getByRole("button", { name: "Send code" }).click();
  const input = widget.getByLabel("Verification code", { exact: true });
  await expect(input).toBeVisible();
  const mail = await page.request.get(control + "/code?email=" + email, { headers });
  expect(mail.ok()).toBe(true);
  await input.fill(await mail.text());
  await widget.getByRole("button", { name: "Verify code" }).click();
  await expect(widget.getByText("Payment method", { exact: true })).toBeVisible();
  return widget;
}
test("a third-party site can reserve at the venue without sending cookies", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/booking/v1/")) requests.push(r.url());
  });
  const widget = await review(page, test.info().project.name === "mobile" ? "09:00" : "10:00");
  await widget.getByRole("radio", { name: "Cash at the venue" }).click();
  await widget.getByRole("checkbox").check();
  const attempts: string[] = [];
  await page.route(nileo + "/api/booking/v1/bookings", async (route) => {
    attempts.push(route.request().postData()!);
    if (attempts.length > 1) return route.continue();
    const first = await route.fetch();
    expect(first.status()).toBe(201);
    await route.abort("failed");
  });
  await widget.getByRole("button", { name: "Confirm booking" }).click();
  await expect(widget.getByRole("alert")).toContainText("avoid a duplicate");
  const response = page.waitForResponse(nileo + "/api/booking/v1/bookings");
  await widget.getByRole("button", { name: "Try again" }).click();
  const saved = await response;
  expect(attempts).toEqual([attempts[0], attempts[0]]);
  expect(await saved.request().headerValue("cookie")).toBeNull();
  expect(saved.status()).toBe(201);
  expect(await saved.json()).toMatchObject({ state: "confirmed", form: null });
  await expect(widget.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
  expect(requests.every((url) => !url.includes("@") && !url.includes("token="))).toBe(true);
  expect(
    await page.evaluate(
      () => Object.keys(localStorage).length + Object.keys(sessionStorage).length,
    ),
  ).toBe(0);
});
test("a signed test-bank callback settles the hosted payment, never the browser return", async ({
  page,
  context,
}) => {
  const widget = await review(page, test.info().project.name === "mobile" ? "11:00" : "12:00");
  await widget.getByRole("radio", { name: "Card", exact: true }).click();
  await widget.getByRole("checkbox").check();
  await widget.getByRole("button", { name: "Confirm booking" }).click();
  await expect(widget.getByRole("heading", { name: "Payment required" })).toBeVisible();
  const target = "https://sis-t.redsys.es:25443/sis/realizarPago";
  await context.route("https://**/*", (route) =>
    route.request().url() === target ? route.fulfill({ body: "Test bank" }) : route.abort(),
  );
  const request = context.waitForEvent("request", (r) => r.url() === target);
  await widget.getByRole("button", { name: "Pay now" }).click();
  const hosted = await request;
  expect(hosted.method()).toBe("POST");
  const fields = Object.fromEntries(new URLSearchParams(hosted.postData()!));
  const data = JSON.parse(Buffer.from(fields.Ds_MerchantParameters!, "base64url").toString());
  expect(data.DS_MERCHANT_AMOUNT).toBe("10000");
  const returned = await context.newPage();
  await returned.goto(data.DS_MERCHANT_URLOK);
  await expect(
    returned.getByRole("heading", { name: /Return to your booking|Vuelve a tu reserva/ }),
  ).toBeVisible();
  await page.bringToFront();
  await expect(widget.getByRole("heading", { name: "Payment required" })).toBeVisible();
  const settled = await page.request.post(control + "/settle", { headers, data: fields });
  expect(settled.status()).toBe(200);
  await widget.getByRole("button", { name: "Check payment" }).click();
  await expect(widget.getByRole("heading", { name: "Payment received" })).toBeVisible();
});
test("an unlisted browser origin cannot read the catalog or post an OTP", async ({ page }) => {
  await page.goto("http://127.0.0.1:4393/");
  const result = await page.evaluate(async (base) => {
    const read = await fetch(base + "/catalog").then(
      () => true,
      () => false,
    );
    const write = await fetch(base + "/code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).then(
      () => true,
      () => false,
    );
    return { read, write };
  }, nileo + "/api/booking/v1");
  expect(result).toEqual({ read: false, write: false });
});
test("an explicitly allowed same-origin site can request a code without cookies", async ({
  page,
}) => {
  await page.goto(nileo + "/sign-in");
  const status = await page.evaluate(async () => {
    const response = await fetch("/api/booking/v1/code", {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "strict-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Same origin",
        locale: "es",
        email: crypto.randomUUID() + "@example.test",
      }),
    });
    return response.ok && Boolean((await response.json()).challengeId);
  });
  expect(status).toBe(true);
});
test("the packaged Spanish example supports keyboard selection and a narrow viewport", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-03-02T12:00:00Z"));
  await page.goto(shop + "/examples/index.html");
  await expect(page.getByRole("heading", { name: "Elige un servicio" })).toBeVisible();
  await page.getByRole("button", { name: /Haircut/ }).click();
  const ana = page.getByRole("radio", { name: "Ana" });
  await ana.focus();
  await ana.press("ArrowRight");
  await expect(page.getByRole("radio", { name: "Bea" })).toBeFocused();
  await page.getByLabel("Fecha", { exact: true }).fill("2026-03-09");
  await expect(page.getByRole("button", { name: "09:00", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.getByText("America/Argentina/Buenos_Aires", { exact: true })).toHaveCount(0);
  await page.getByLabel("Fecha", { exact: true }).blur();
  await page.screenshot({ path: test.info().outputPath("example.png"), fullPage: true });
});

test("owner can enable Turnstile from Integrations for an existing storefront", async ({
  page,
  context,
}) => {
  const session = await page.request.get(control + "/owner", { headers });
  const cookies = (await session.text()).split("; ").map((pair) => ({
    name: pair.slice(0, pair.indexOf("=")),
    value: pair.slice(pair.indexOf("=") + 1),
    url: nileo,
  }));
  await context.addCookies(cookies);
  await page.goto(nileo + "/admin/settings?section=integrations");
  const toggle = page.getByRole("checkbox", {
    name: /Activar Cloudflare Turnstile|Require Cloudflare Turnstile/,
  });
  const inherit = page.getByRole("checkbox", {
    name: /Usar los dominios del servidor|Use server domains/,
  });
  await inherit.uncheck();
  await page.locator("#booking-origins").fill("https://shop.example.org");
  const saveAccess = page.getByRole("button", {
    name: /Guardar acceso a reservas|Save booking access/,
  });
  await saveAccess.click();
  await expect(page.getByText(/Acceso a reservas guardado|Booking access saved/)).toBeVisible();
  const catalog = nileo + "/api/booking/v1/catalog";
  expect((await page.request.get(catalog, { headers: { origin: shop } })).status()).toBe(403);
  expect(
    (await page.request.get(catalog, { headers: { origin: "https://shop.example.org" } })).status(),
  ).toBe(200);
  await inherit.check();
  await toggle.check();
  const panel = page.getByRole("region", { name: /Reservas en otras webs|Embedded bookings/ });
  await panel.getByLabel(/Clave pública|Site key/).fill("local_site_key");
  await panel.locator("[name=secret]").fill("local_test_secret");
  const save = panel.getByRole("button", { name: /Guardar acceso a reservas|Save booking access/ });
  await save.click();
  await expect(panel.getByRole("status")).toBeVisible();
  const merchant = await context.newPage();
  await merchant.route("https://challenges.cloudflare.com/turnstile/v0/api.js*", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `window.turnstile={render(el,config){
 if(config.sitekey==="local_site_key" && config.action==="nileo_booking" && el.isConnected) setTimeout(()=>config.callback("local_test_token"),1);
 return "demo";},remove(){}};`,
    }),
  );
  try {
    const widget = await review(merchant, "14:00");
    await expect(widget.locator('[slot="challenge"]')).toHaveCount(0);
  } finally {
    await toggle.uncheck();
    await save.click();
    await expect(panel.getByRole("status")).toBeVisible();
  }
});
