import { expect, test } from "@playwright/test";
import { expectNoHorizontalScroll } from "./admin-helpers";
import { expectNoSeriousA11yViolations, signInThroughUi } from "./helpers";
import { waitForMail } from "./mail";

test("a campaign header is previewed, reopens from its saved draft, and can be removed", async ({
  page,
}) => {
  const email = process.env.E2E_OWNER_EMAIL;
  const password = process.env.E2E_OWNER_PASSWORD;
  if (!email || !password) {
    test.skip(true, "The isolated owner is required");
    return;
  }
  const name = `Header image ${crypto.randomUUID()}`;
  await signInThroughUi(page, email, "/admin/marketing", password);
  await page.getByRole("button", { name: "Campaigns and automations", exact: true }).click();
  await page.getByRole("button", { name: "New campaign", exact: true }).click();
  const draft = page.getByRole("dialog", { name: "New campaign", exact: true });
  await draft.getByLabel("Campaign name", { exact: true }).fill(name);
  await draft.getByLabel("Email subject", { exact: true }).fill("Open studio");
  await draft.getByLabel("Email message", { exact: true }).fill("Join us on Saturday.");
  await draft.getByRole("radio", { name: "With layout" }).check();
  const picker = draft.getByLabel(/^Header image/);
  await picker.setInputFiles({
    name: "header.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAwAAAAGCAIAAAB4jOjWAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWOYZRFHEDEMVUUAJmlVgfbTbXoAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  const description = draft.getByLabel("Image description");
  await expect(description).toBeEditable();
  await draft.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(draft.getByText("Describe the image for readers who cannot see it.")).toBeVisible();
  await description.fill("The pink studio entrance");
  await expect(draft.getByRole("img", { name: "The pink studio entrance" })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectNoSeriousA11yViolations(page, "Campaign header editor");
  await draft.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(draft).not.toBeVisible();

  await page.getByRole("button", { name: new RegExp(name) }).click();
  const reopened = page.getByRole("dialog", { name: "Edit", exact: true });
  await expect(reopened.getByLabel("Image description")).toHaveValue("The pink studio entrance");
  await expect(reopened.getByRole("img", { name: "The pink studio entrance" })).toBeVisible();
  await reopened.getByRole("button", { name: "Remove image", exact: true }).click();
  await reopened.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(reopened).not.toBeVisible();
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await expect(reopened.getByLabel(/^Header image/)).toBeAttached();
  await expect(reopened.getByLabel("Image description")).toHaveCount(0);
});

test("booking invitations review selected contacts without granting marketing permission", async ({
  page,
}) => {
  const email = process.env.E2E_OWNER_EMAIL;
  const password = process.env.E2E_OWNER_PASSWORD;
  if (!email || !password) {
    test.skip(true, "The isolated owner is required");
    return;
  }
  await signInThroughUi(page, email, "/admin/marketing", password);
  await expect(page).toHaveURL(/\/admin\/marketing$/);
  const contact = `Invitation contact ${crypto.randomUUID()}`;
  const created = await page.request.post("/api/admin/clients", {
    headers: { Origin: new URL(page.url()).origin },
    data: { id: crypto.randomUUID(), name: contact },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id: clientId } = await created.json();
  await page.getByRole("button", { name: "Campaigns and automations", exact: true }).click();
  await page.getByRole("button", { name: "Invite to book", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Invite to book", exact: true });
  const search = editor.getByRole("searchbox", { name: "Search clients" });
  await search.fill(contact);
  await search.press("Enter");
  await editor.getByRole("checkbox", { name: contact, exact: true }).check();
  await expect(editor.getByRole("status")).toHaveText("1 selected");
  await expectNoHorizontalScroll(page);
  const [draft] = await Promise.all([
    page.waitForResponse(
      (response) => response.url().endsWith("/campaigns") && response.request().method() === "POST",
    ),
    editor.getByRole("button", { name: "Save and review recipients", exact: true }).click(),
  ]);
  expect(draft.ok()).toBe(true);
  expect(await draft.json()).toMatchObject({
    audience: { selectedClientIds: [clientId] },
    counts: { pending: 0, sent: 0 },
  });
  const review = page.getByRole("dialog", { name: "Review recipients", exact: true });
  await expect(review.getByText("0 eligible recipients now")).toBeVisible();
  await expect(review.getByText(/1 people will not receive it/)).toBeVisible();
  await expect(review.getByRole("button", { name: "Confirm delivery" })).toBeDisabled();
  await expectNoHorizontalScroll(page);
  await expectNoSeriousA11yViolations(page, "Booking invitation recipient review");
});

test("a draft email test reaches the owner's inbox without activating the campaign", async ({
  page,
}) => {
  const email = process.env.E2E_OWNER_EMAIL;
  const password = process.env.E2E_OWNER_PASSWORD;
  if (!email || !password) {
    test.skip(true, "The isolated owner and SMTP sink are required");
    return;
  }

  const label = crypto.randomUUID();
  await signInThroughUi(page, email, "/admin/marketing", password);
  await page
    .getByRole("button", { name: "Campaigns and automations", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "New campaign", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "New campaign", exact: true });
  await editor.getByLabel("Campaign name", { exact: true }).fill(`Test ${label}`);
  await editor.getByLabel("Email subject", { exact: true }).fill(`Preview ${label}`);
  await editor.getByLabel("Email message", { exact: true }).fill(`Hello {{first_name}}. ${label}`);
  await editor.getByRole("button", { name: "Save and review recipients", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review recipients", exact: true });
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.url().endsWith("/test-email")),
    review.getByRole("button", { name: "Send test to my email", exact: true }).click(),
  ]);
  expect(response.ok()).toBe(true);
  expect(await response.json()).toEqual({ status: "accepted", requestId: expect.any(String) });
  await expect(review.getByText("Test email accepted. Check your inbox.")).toBeVisible();
  const message = await waitForMail(email, { subject: new RegExp(`Preview ${label}`) });
  expect(message.subject).toBe(`[Prueba / Test] Preview ${label}`);
  expect(message.text).toContain(label);
  expect(message.html).not.toContain("/marketing/opt-out");
  const draft = await page.request.get(response.url().replace(/\/test-email$/, ""));
  expect(await draft.json()).toMatchObject({ status: "draft", counts: { pending: 0, sent: 0 } });
  await expectNoHorizontalScroll(page);
  await expectNoSeriousA11yViolations(page, "Marketing test email");
});
