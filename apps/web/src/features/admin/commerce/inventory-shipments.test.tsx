import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { InventoryShipments } from "./inventory-shipments";

const originalFetch = globalThis.fetch;
const CENTRE = "01a24d33-2b93-7082-9c6d-5b15abe81f01";
const DYE = "01a24d33-2b95-7727-a51b-d2b0f71239e1";
const SHIPMENT = "01a24d33-2b95-7727-a51b-d2b0f71239e2";
let requests: { url: string; method: string; body?: unknown }[];

const failed = {
  id: SHIPMENT,
  centreId: CENTRE,
  centreName: "Centro 2",
  status: "failed",
  lines: [{ productId: DYE, sku: "TINTE", name: "Tinte castaño", quantity: 2 }],
  note: null,
  attempts: 1,
  lastError: "unknown_products:Tinte castaño",
  createdAt: "2026-12-06T10:00:00.000Z",
  deliveredAt: null,
  cancelledAt: null,
};

beforeEach(() => {
  requests = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("/cancel")) return Response.json({ ...failed, status: "cancelled" });
    if (method === "POST")
      return Response.json({ ...failed, status: "delivered", lastError: null }, { status: 201 });
    if (url.includes("/admin/inventory/products"))
      return Response.json({
        products: [
          {
            id: DYE,
            name: "Tinte castaño",
            sku: "TINTE",
            barcode: null,
            description: null,
            category: null,
            brand: null,
            resellable: false,
            targetStock: null,
            currency: "EUR",
            priceCents: 0,
            taxBasisPoints: 0,
            unitLabel: "tubos",
            packageContent: null,
            canManage: true,
            storageLocation: null,
            active: true,
            stockOnHand: 4,
            stockReserved: 0,
            available: 4,
            lowStockThreshold: 0,
            lowStock: false,
            version: 1,
            createdAt: "2026-12-01T10:00:00.000Z",
            updatedAt: "2026-12-01T10:00:00.000Z",
          },
        ],
        pagination: { page: 1, pageSize: 8, total: 1 },
      });
    return Response.json({
      shipments: [failed],
      centres: [{ id: CENTRE, name: "Centro 2" }],
      canManage: true,
    });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("stock is sent to another centre of the chain", async () => {
  renderApp(<InventoryShipments canWrite onEditingChange={() => {}} />, { locale: "es-ES" });
  fireEvent.change(await screen.findByLabelText("Añadir un producto"), {
    target: { value: "tinte" },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Añadir Tinte castaño" }));
  const quantity = screen.getByLabelText("Tinte castaño (tubos)");
  fireEvent.change(quantity, { target: { value: "5" } });
  expect(screen.getByText("Entre 1 y 4")).toBeTruthy();
  fireEvent.change(quantity, { target: { value: "3" } });
  fireEvent.click(screen.getByRole("button", { name: "Enviar" }));
  await waitFor(() =>
    expect(
      requests.find(
        (request) => request.url.endsWith("/admin/chain/shipments") && request.method === "POST",
      )?.body,
    ).toMatchObject({ centreId: CENTRE, lines: [{ productId: DYE, quantity: 3 }], note: null }),
  );
});

test("a shipment the other centre could not take is cancelled and its units come back", async () => {
  renderApp(<InventoryShipments canWrite onEditingChange={() => {}} />, { locale: "es-ES" });
  expect(await screen.findByText("No entregado")).toBeTruthy();
  expect(
    screen.getByText(
      "El otro centro no tiene estos productos: Tinte castaño. Créalos allí con el mismo SKU o código de barras, o cancela el envío.",
    ),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancelar el envío a Centro 2" }));
  await waitFor(() =>
    expect(requests.some((request) => request.url.endsWith(`/${SHIPMENT}/cancel`))).toBe(true),
  );
});
