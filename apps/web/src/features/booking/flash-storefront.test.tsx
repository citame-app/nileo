import { expect, test } from "bun:test";
import { publicFlashOfferSchema } from "@sob/contracts";
import { screen } from "@testing-library/react";
import { renderApp } from "../../../test/render";
import { FlashOfferDetails } from "./flash-storefront";

const offer = publicFlashOfferSchema.parse({
  id: "0190d2d6-1111-7000-8000-000000000001",
  name: "Otoño",
  code: "OTONO",
  kind: "percent",
  value: 2000,
  minimumSpendCents: 0,
  maximumDiscountCents: null,
  perClientLimit: null,
  endsAt: "2026-12-20T18:00:00.000Z",
  allServices: false,
  services: [{ id: "0190d2d6-1111-7000-8000-000000000002", name: "Corte" }],
  referencePrices: [
    {
      serviceId: "0190d2d6-1111-7000-8000-000000000002",
      name: "Corte",
      priceCents: 3000,
      lowestPriceCents: 2200,
    },
    {
      serviceId: "0190d2d6-1111-7000-8000-000000000003",
      name: "Color",
      priceCents: 5000,
      lowestPriceCents: null,
    },
  ],
});

test("an offer shows each service's price and its lowest price of the previous 30 days", () => {
  renderApp(<FlashOfferDetails offer={offer} />, { locale: "es-ES" });
  expect(screen.getByText("Precios de referencia")).toBeTruthy();
  const corte = screen.getByText(/Corte:/);
  expect(corte.textContent).toMatch(/Corte: 30\s€/);
  expect(corte.textContent).toMatch(/precio más bajo en los 30 días anteriores a la oferta: 22\s€/);
  const color = screen.getByText(/Color:/);
  expect(color.textContent).not.toContain("precio más bajo");
});
