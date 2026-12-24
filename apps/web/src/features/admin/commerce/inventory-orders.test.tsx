import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Product } from "@sob/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { InventoryOrders } from "./inventory-orders";

const originalFetch = globalThis.fetch;
const page = { page: 1, pageSize: 100, total: 0 };
const product = (id: string, name: string, extra: Partial<Product>): Product => ({
  id,
  name,
  sku: name.toUpperCase().replaceAll(" ", "-"),
  barcode: null,
  description: null,
  currency: "EUR",
  priceCents: 1500,
  taxBasisPoints: 2100,
  unitLabel: "unit",
  storageLocation: null,
  active: true,
  stockOnHand: 1,
  stockReserved: 0,
  available: 1,
  lowStockThreshold: 2,
  lowStock: true,
  version: 1,
  createdAt: "2026-03-01T10:00:00.000Z",
  updatedAt: "2026-03-01T10:00:00.000Z",
  ...extra,
});
let productQueries: URLSearchParams[];

beforeEach(() => {
  productQueries = [];
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input), "http://x");
    if (url.pathname.endsWith("/admin/inventory/orders"))
      return Response.json({ orders: [], generation: "gen1", pagination: page });
    if (url.pathname.endsWith("/admin/inventory/suppliers"))
      return Response.json({ suppliers: [], generation: "gen1", pagination: page });
    if (url.pathname.endsWith("/admin/inventory/products")) {
      productQueries.push(url.searchParams);
      return Response.json({
        products: [
          product("0198f5a0-7b1c-7000-8000-000000000a01", "Repair shampoo", { targetStock: 10 }),
          product("0198f5a0-7b1c-7000-8000-000000000a02", "Hair mask", {
            available: 0,
            stockOnHand: 0,
          }),
        ],
        pagination: { ...page, total: 2 },
      });
    }
    return Response.json({});
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a new purchase order adds the low-stock products with the units to reach the target", async () => {
  renderApp(
    <InventoryOrders
      canWrite
      userId="owner"
      navigation={{}}
      onNavigation={() => {}}
      onEditingChange={() => {}}
    />,
    { locale: "es-ES" },
  );
  const create = (await screen.findByRole("button", { name: "Nuevo pedido" })) as HTMLButtonElement;
  await waitFor(() => expect(create.disabled).toBe(false));
  fireEvent.click(create);
  fireEvent.click(await screen.findByRole("button", { name: "Añadir productos con stock bajo" }));
  expect(await screen.findByText("Productos con stock bajo añadidos: 2")).toBeTruthy();
  expect(productQueries[0]?.get("lowStock")).toBe("true");
  const quantities = screen.getAllByLabelText("Cantidad") as HTMLInputElement[];
  expect(quantities.map((input) => input.value)).toEqual(["9", "3"]);

  fireEvent.click(screen.getByRole("button", { name: "Añadir productos con stock bajo" }));
  expect(await screen.findByText("No hay más productos con stock bajo.")).toBeTruthy();
  expect(screen.getAllByLabelText("Cantidad")).toHaveLength(2);
});
