import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Product, ProductHistory } from "@sob/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { ProductChangeHistory, ProductCosting, SellProductButton } from "./product-insights";
import { QuickStockAdjust } from "./quick-stock-adjust";

const realFetch = globalThis.fetch;
const id = "0198f5a0-7b1c-7000-8000-000000000200";
const product: Product = {
  id,
  name: "Repair shampoo",
  sku: "SHAMPOO",
  barcode: null,
  description: null,
  priceCents: 2420,
  currency: "EUR",
  costCents: 700,
  costing: {
    lastCostCents: 900,
    lastCostAt: "2026-03-09T12:00:00.000Z",
    averageCostCents: 800,
    stockValueCents: "4000",
    unitMarginCents: 1200,
  },
  taxBasisPoints: 2100,
  unitLabel: "unit",
  storageLocation: null,
  active: true,
  stockOnHand: 5,
  stockReserved: 0,
  available: 5,
  lowStockThreshold: 1,
  lowStock: false,
  version: 4,
  createdAt: "2026-03-09T12:00:00.000Z",
  updatedAt: "2026-03-09T12:00:00.000Z",
};
let history: ProductHistory;
let posts: { path: string; body: Record<string, unknown> }[];
beforeEach(() => {
  posts = [];
  history = {
    entries: [
      {
        id: "0198f5a0-7b1c-7000-8000-000000000301",
        action: "updated",
        at: "2026-03-10T12:00:00.000Z",
        actorName: "Marta",
        changes: [
          { field: "priceCents", before: 2000, after: 2420 },
          { field: "resellable", before: true, after: false },
          { field: "taxBasisPoints", before: 1000, after: 2100 },
          { field: "brand", before: null, after: "Kérastase" },
          { field: "classification" },
        ],
      },
      {
        id: "0198f5a0-7b1c-7000-8000-000000000302",
        action: "created",
        at: "2026-03-09T12:00:00.000Z",
        actorName: null,
        changes: [],
      },
    ],
    pagination: { page: 1, pageSize: 20, total: 2 },
  };
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (init?.method === "POST") {
      posts.push({ path: pathname, body: JSON.parse(String(init.body)) });
      return Response.json({
        ...product,
        version: 5,
        stockOnHand: 3,
        inventoryGeneration: "gen-1",
      });
    }
    if (pathname.endsWith("/history")) return Response.json(history);
    if (pathname.endsWith(`/products/${id}`))
      return Response.json({ ...product, inventoryGeneration: "gen-1" });
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("purchase costs show the last price with its date, average, stock value and margin", () => {
  renderApp(<ProductCosting product={product} />);
  expect(screen.getByText("Last purchase price")).toBeInTheDocument();
  expect(screen.getByText("€9")).toBeInTheDocument();
  expect(screen.getByText(/Mar 9, 2026/)).toBeInTheDocument();
  expect(screen.getByText("€8")).toBeInTheDocument();
  expect(screen.getByText("€40.00")).toBeInTheDocument();
  expect(screen.getByText("€12")).toBeInTheDocument();
});

test("purchase costs stay hidden without cost access", () => {
  const { costing: _, costCents: __, ...hidden } = product;
  const { container } = renderApp(<ProductCosting product={hidden} />);
  expect(container).toBeEmptyDOMElement();
});

test("product history formats money, percentages, booleans and references", async () => {
  renderApp(<ProductChangeHistory productId={id} />, { locale: "es-ES" });
  expect(await screen.findByText("Marta")).toBeInTheDocument();
  expect(screen.getByText(/Precio de venta: 20\s€ → 24,20\s€/)).toBeInTheDocument();
  expect(screen.getByText(/A la venta: Sí → No/)).toBeInTheDocument();
  expect(screen.getByText(/IVA: 10\s% → 21\s%/)).toBeInTheDocument();
  expect(screen.getByText(/Marca: — → Kérastase/)).toBeInTheDocument();
  expect(screen.getByText("Clasificación")).toBeInTheDocument();
  expect(screen.getByText("Producto creado")).toBeInTheDocument();
});

test("quick adjustment records a typed reason with an optional note", async () => {
  const saved = mock(() => {});
  renderApp(<QuickStockAdjust product={product} userId="owner-1" onSaved={saved} />);
  fireEvent.click(screen.getByRole("button", { name: "Adjust stock of Repair shampoo" }));
  const decrease = await screen.findByRole("button", { name: "Remove one" });
  fireEvent.click(decrease);
  fireEvent.click(decrease);
  expect(screen.getByLabelText("Adjustment")).toHaveValue("-2");
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "breakage" } });
  fireEvent.change(screen.getByLabelText("Note (optional)"), {
    target: { value: "Dropped" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.path).toBe(`/api/admin/inventory/products/${id}/movements`);
  expect(posts[0]?.body).toMatchObject({
    kind: "consume",
    quantity: 2,
    reasonCode: "breakage",
    reason: "Dropped",
    version: 4,
    generation: "gen-1",
    actorUserId: "owner-1",
  });
  await waitFor(() => expect(saved).toHaveBeenCalled());
});

test("quick adjustment adds units as a delivery without a note", async () => {
  renderApp(<QuickStockAdjust product={product} userId="owner-1" onSaved={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Adjust stock of Repair shampoo" }));
  fireEvent.change(await screen.findByLabelText("Adjustment"), { target: { value: "+3" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.body).toMatchObject({
    kind: "receive",
    quantity: 3,
    reasonCode: "receipt",
    reason: "",
  });
});

test("the sell button hands the product to the point of sale", () => {
  const onSell = mock((_: Product) => {});
  renderApp(<SellProductButton product={product} onSell={onSell} />);
  fireEvent.click(screen.getByRole("button", { name: "Sell" }));
  expect(onSell).toHaveBeenCalledWith(product);
});
