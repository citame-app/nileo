import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { InventoryUsage } from "./inventory-usage";

const originalFetch = globalThis.fetch;
const SERVICE = "01a24d33-2b93-7082-9c6d-5b15abe81f01";
const DYE = "01a24d33-2b95-7727-a51b-d2b0f71239e1";
let bodies: unknown[];
let usage: {
  productId: string;
  name: string;
  unitLabel: string;
  active: boolean;
  quantity: string;
}[];

beforeEach(() => {
  bodies = [];
  usage = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as {
        products: { productId: string; quantity: string }[];
      };
      bodies.push(body);
      usage = body.products.map((row) => ({
        ...row,
        name: "Tinte castaño",
        unitLabel: "tubo",
        active: true,
      }));
      return Response.json({ serviceId: SERVICE, serviceName: "Color", products: usage });
    }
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
            unitLabel: "tubo",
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
      services: [{ serviceId: SERVICE, serviceName: "Color", products: usage }],
      canManage: true,
    });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a manager adds half a tube of dye to a service", async () => {
  renderApp(<InventoryUsage canWrite onEditingChange={() => {}} />, { locale: "es-ES" });
  expect(await screen.findByText("Todavía ningún servicio gasta productos.")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Servicio"), { target: { value: SERVICE } });
  fireEvent.change(await screen.findByLabelText("Añadir un producto"), {
    target: { value: "tinte" },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Añadir Tinte castaño" }));
  const quantity = screen.getByLabelText("Tinte castaño (tubo por servicio)");
  fireEvent.change(quantity, { target: { value: "0,5" } });
  fireEvent.click(screen.getByRole("button", { name: "Guardar productos" }));
  await waitFor(() =>
    expect(bodies).toEqual([{ products: [{ productId: DYE, quantity: "0,5" }] }]),
  );
  expect(await screen.findByText("Tinte castaño: 0,5 tubo")).toBeTruthy();
});

test("an amount of zero cannot be saved", async () => {
  usage = [
    { productId: DYE, name: "Tinte castaño", unitLabel: "tubo", active: true, quantity: "1" },
  ];
  renderApp(<InventoryUsage canWrite onEditingChange={() => {}} />, { locale: "es-ES" });
  fireEvent.click(await screen.findByRole("button", { name: "Editar" }));
  fireEvent.change(screen.getByLabelText(/Tinte castaño \(tubo por servicio\)/), {
    target: { value: "0" },
  });
  expect(await screen.findByText(/Indica una cantidad mayor que 0/)).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Guardar productos" }) as HTMLButtonElement).disabled,
  ).toBe(true);
});
