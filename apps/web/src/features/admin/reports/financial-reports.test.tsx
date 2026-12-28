import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { FinancialReports } from "./financial-reports";

const ANA = "0198f5a0-7b1c-7000-8000-000000000201";
const CLIENT = "0198f5a0-7b1c-7000-8000-000000000202";
const realFetch = globalThis.fetch;
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
let urls: string[];

beforeEach(() => {
  urls = [];
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = new URL(String(input), "http://localhost");
    urls.push(url.pathname + url.search);
    switch (url.pathname) {
      case "/api/admin/staff":
        return json({
          staff: [{ id: ANA, displayName: "Ana", active: true, userId: null, serviceIds: [] }],
        });
      case "/api/admin/reports/fiscal":
        return json({
          from: "2026-02-01",
          to: "2026-02-28",
          timezone: "Europe/Madrid",
          source: "mixed",
          rates: [
            {
              taxBasisPoints: 2100,
              baseCents: 10000,
              taxCents: 2100,
              totalCents: 12100,
              documents: 3,
            },
            { taxBasisPoints: 0, baseCents: 500, taxCents: 0, totalCents: 500, documents: 1 },
          ],
          byKind: [
            { kind: "F2", baseCents: 10000, taxCents: 2100, totalCents: 12100, documents: 3 },
            { kind: "receipt", baseCents: 500, taxCents: 0, totalCents: 500, documents: 1 },
          ],
          totals: { baseCents: 10500, taxCents: 2100, totalCents: 12600, documents: 4 },
          replacements: 1,
        });
      case "/api/admin/reports/staff-methods":
        return json({
          from: "2026-02-01",
          to: "2026-02-28",
          totalCents: 12500,
          methods: [
            { method: "cash", methodLabel: null, netCents: 9500 },
            { method: "external_other", methodLabel: "Bizum", netCents: 3000 },
          ],
          rows: [
            { staffId: ANA, displayName: "Ana", totalCents: 6500, netCents: [6500, 0] },
            { staffId: null, displayName: null, totalCents: 6000, netCents: [3000, 3000] },
          ],
        });
      case "/api/admin/reports/tips":
        return json({
          from: "2026-02-01",
          to: "2026-02-28",
          totalCents: 800,
          receipts: 2,
          rows: [
            { staffId: ANA, displayName: "Ana", tipsCents: 800, receipts: 2, averageCents: 400 },
          ],
        });
      case "/api/admin/reports/discounts":
        return json({
          from: "2026-02-01",
          to: "2026-02-28",
          totalCents: 1200,
          receipts: 2,
          bySource: [
            { source: "manual", amountCents: 300, count: 1 },
            { source: "code", amountCents: 900, count: 1 },
          ],
          byPromotion: [
            { source: "code", name: "Primavera", code: "SPRING", amountCents: 900, count: 1 },
          ],
          byStaff: [{ staffId: ANA, displayName: "Ana", amountCents: 1200, count: 2 }],
          byItem: [{ kind: "service", itemId: null, name: "Corte", amountCents: 1200, count: 2 }],
        });
      case "/api/admin/reports/receivables":
        return json({
          asOf: "2026-02-28",
          from: "2025-02-28",
          to: "2026-02-28",
          totalCents: 3000,
          unknownAmounts: 1,
          buckets: [
            { bucket: "0_30", amountCents: 3000, items: 1 },
            { bucket: "31_60", amountCents: 0, items: 0 },
            { bucket: "61_90", amountCents: 0, items: 0 },
            { bucket: "over_90", amountCents: 0, items: 1 },
          ],
          rows: [
            {
              kind: "appointment",
              id: CLIENT,
              appointmentId: CLIENT,
              clientId: CLIENT,
              clientName: "Lucía",
              staffId: ANA,
              date: "2026-02-20",
              ageDays: 8,
              bucket: "0_30",
              amountCents: 3000,
              description: "Corte",
            },
            {
              kind: "cancellation_fee",
              id: ANA,
              appointmentId: ANA,
              clientId: CLIENT,
              clientName: "Lucía",
              staffId: ANA,
              date: "2025-10-20",
              ageDays: 131,
              bucket: "over_90",
              amountCents: null,
              description: "no_show",
            },
          ],
        });
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Opens a folded report card by its heading and returns the card. */
const cardOf = (name: string) => {
  // The first region is the card; the scrollable table inside carries the same name.
  const [card] = screen.getAllByRole("region", { name });
  if (!card) throw new Error(`No report card named ${name}`);
  return card;
};
const openCard = (name: string) => {
  const card = cardOf(name);
  fireEvent.click(within(card).getByRole("heading", { name }));
  return card;
};

test("shows VAT by rate, tips, discounts and aged receivables for the chosen dates", async () => {
  renderApp(<FinancialReports initial={{ from: "2026-02-01", to: "2026-02-28" }} />, {
    locale: "es-ES",
  });
  const fiscal = await screen.findByRole("table", { name: "Informe fiscal por tipo de IVA" });
  // Folded: the VAT due is in sight, the table only once opened.
  const fiscalCard = cardOf("Informe fiscal por tipo de IVA");
  expect(fiscalCard.querySelector("summary")?.textContent?.replace(/\s/g, " ")).toContain("21 €");
  expect(fiscal).not.toBeVisible();
  openCard("Informe fiscal por tipo de IVA");
  const rate = within(fiscal).getByRole("row", { name: /21 %/ });
  expect(
    within(rate)
      .getAllByRole("cell")
      .map((c) => c.textContent?.replace(/\s/g, " ")),
  ).toEqual(["100 €", "21 €", "121 €", "3"]);
  expect(
    screen.getByText("Origen: facturas emitidas y tiques que no se facturaron."),
  ).toBeVisible();
  expect(
    screen.getByText("1 facturas completas que sustituyen a simplificadas no se suman de nuevo."),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Exportar CSV fiscal" })).toBeVisible();
  const tips = await screen.findByRole("table", { name: "Propinas por profesional" });
  const tipsCard = cardOf("Propinas por profesional");
  expect(tipsCard.querySelector("summary")?.textContent?.replace(/\s/g, " ")).toContain("8 €");
  openCard("Propinas por profesional");
  expect(tips).toBeVisible();
  const methods = await screen.findByRole("table", {
    name: "Ingresos por profesional y método de pago",
  });
  openCard("Ingresos por profesional y método de pago");
  expect(within(methods).getByRole("columnheader", { name: "Bizum" })).toBeVisible();
  const cells = (name: RegExp) =>
    within(within(methods).getByRole("row", { name }))
      .getAllByRole("cell")
      .map((c) => c.textContent?.replace(/\s/g, " "));
  expect(cells(/^Ana/)).toEqual(["65 €", "0 €", "65 €"]);
  expect(cells(/^Total/)).toEqual(["95 €", "30 €", "125 €"]);
  const promotions = await screen.findByRole("table", { name: "Por promoción" });
  openCard("Descuentos");
  expect(within(promotions).getByText("Primavera (SPRING)")).toBeVisible();
  const detail = await screen.findByRole("table", { name: "Detalle" });
  openCard("Pendiente de cobro");
  expect(within(detail).getByText("Tasa por inasistencia")).toBeVisible();
  expect(within(detail).getByText("Precio pendiente")).toBeVisible();
  // The method behind each report is one click away, not printed under the title.
  expect(screen.getAllByRole("button", { name: "¿Cómo se calcula?" }).length).toBeGreaterThan(0);
  expect(urls).toContain("/api/admin/reports/fiscal?from=2026-02-01&to=2026-02-28");
  expect(urls).toContain("/api/admin/reports/receivables?from=2025-02-28&to=2026-02-28");
});
