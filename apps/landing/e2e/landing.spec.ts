import { expect, test } from "@playwright/test";

for (const width of [320, 390, 768, 1024, 1440]) {
  test(`recorrido del centro a ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await page.evaluate(() => document.fonts.ready);
    await expect(page.getByRole("link", { name: "Instalar Nileo" })).toHaveAttribute(
      "href",
      "https://github.com/citame-app/nileo/blob/main/docs/self-hosting.md",
    );
    if (width <= 760) await page.getByRole("button", { name: "Menú" }).click();
    await page.getByRole("link", { name: "Funciones" }).click();
    await page.getByText("Historial de clientes").click();
    await expect(page.getByText(/Manicura semipermanente/)).toBeVisible();
    await page.getByText("Cobros e inventario").click();
    await expect(page.getByText("53 €")).toBeVisible();
    await page.getByRole("button", { name: "17:00" }).click();
    await expect(page.getByText("Ejemplo de cita de 17:00 a 17:30")).toBeVisible();
    await expect(page.locator("#precios")).toContainText("10 € + IVA al mes por centro");
    await expect(page.locator("#precios")).toContainText("inferior a 200.000 USD");
    await expect(page.getByRole("link", { name: "Nileo Community License 1.0" })).toHaveAttribute(
      "href",
      "https://github.com/citame-app/nileo/blob/main/LICENSE",
    );
    await page.getByText("Cómo vincular mi centro").click();
    await expect(page.locator("#vincular p")).toBeVisible();
    await page.reload();
    await expect(page.locator("#vincular p")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    expect(
      await page
        .locator('a[href^="#"]')
        .evaluateAll((links) =>
          links.every((link) => document.getElementById((link as HTMLAnchorElement).hash.slice(1))),
        ),
    ).toBe(true);
  });
}
