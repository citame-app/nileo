import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "../../../../test/render";
import { InventoryCount } from "./inventory-count";

const realFetch = globalThis.fetch;
const serum = "0198f5a0-7b1c-7000-8000-000000000100";
const mask = "0198f5a0-7b1c-7000-8000-000000000101";
const photo = "0198f5a0-7b1c-7000-8000-000000000900";
const backRoom = "0198f5a0-7b1c-7000-8000-000000000300";
const finishedId = "0198f5a0-7b1c-7000-8000-000000000500";

type Call = { method: string; path: string; body: Record<string, unknown> | null };
let calls: Call[];
let stockQueries: URLSearchParams[];
let drafts: Map<string, Record<string, unknown>>;

const balances = () => [
  {
    productId: serum,
    sku: "SERUM",
    name: "Repair serum",
    photoVersion: photo,
    active: true,
    version: 4,
    onHand: 5,
    reserved: 1,
  },
  {
    productId: mask,
    sku: "MASK",
    name: "Hydrating mask",
    active: true,
    version: 2,
    onHand: 3,
    reserved: 0,
  },
];

const names: Record<string, [string, string]> = {
  [serum]: ["Repair serum", "SERUM"],
  [mask]: ["Hydrating mask", "MASK"],
};

function summary(overrides: Record<string, unknown>) {
  return {
    id: finishedId,
    number: 7,
    status: "finished",
    version: 2,
    warehouseId: null,
    warehouseName: null,
    countedOn: "2026-03-08",
    includeEmpty: false,
    note: "Quarter close",
    lineCount: 1,
    updatedByName: "Ana",
    createdAt: "2026-03-08T10:00:00.000Z",
    updatedAt: "2026-03-08T11:00:00.000Z",
    finishedAt: "2026-03-08T11:00:00.000Z",
    differenceUnits: -2,
    differenceCostCents: -1400,
    productsMissingCost: 0,
    ...overrides,
  };
}

const finished = () => ({
  ...summary({}),
  generation: "reviewed",
  lines: [
    {
      productId: serum,
      name: "Repair serum",
      sku: "SERUM",
      unitLabel: "unit",
      photoVersion: photo,
      counted: 3,
      expected: 5,
      recordedQuantity: 3,
      quantityDelta: -2,
      unitCostCents: 700,
    },
  ],
});

function documentFrom(id: string, body: Record<string, unknown>, status = "draft") {
  const lines = (body.lines as { productId: string; counted: number; expected: number }[]).map(
    (line) => ({
      ...line,
      name: names[line.productId]?.[0] ?? "Product",
      sku: names[line.productId]?.[1] ?? "SKU",
      unitLabel: "unit",
      recordedQuantity: null,
      quantityDelta: null,
    }),
  );
  return {
    ...summary({
      id,
      number: 8,
      status,
      version: Number(body.version) + 1,
      warehouseId: body.warehouseId === "main" ? null : body.warehouseId,
      warehouseName: body.warehouseId === "main" ? null : "Back room",
      countedOn: body.countedOn,
      includeEmpty: body.includeEmpty,
      note: body.note,
      lineCount: lines.length,
      finishedAt: null,
      differenceUnits: null,
      differenceCostCents: null,
      productsMissingCost: null,
    }),
    generation: "reviewed",
    lines,
  };
}

beforeEach(() => {
  calls = [];
  stockQueries = [];
  drafts = new Map();
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ method, path, body });
    const take = path.match(/\/stock-takes\/([\da-f-]+)(?:\/(finish|delete))?$/);
    if (take) {
      const [, id = "", action] = take;
      if (id === finishedId) return Response.json(finished());
      if (method === "PUT" && body) {
        const saved = documentFrom(id, body);
        drafts.set(id, saved);
        return Response.json(saved);
      }
      const draft = drafts.get(id);
      if (!draft) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      if (action === "delete") {
        drafts.delete(id);
        return new Response(null, { status: 204 });
      }
      if (action === "finish") {
        const done = { ...draft, status: "finished", version: Number(draft.version) + 1 };
        const result = {
          ...done,
          finishedAt: "2026-03-09T12:00:00.000Z",
          differenceUnits: -2,
          differenceCostCents: null,
          productsMissingCost: 1,
          lines: (draft.lines as Record<string, unknown>[]).map((line) => ({
            ...line,
            recordedQuantity: line.counted,
            quantityDelta: Number(line.counted) - Number(line.expected),
          })),
        };
        drafts.set(id, result);
        return Response.json(result);
      }
      return Response.json(draft);
    }
    if (path.endsWith("/stock-takes"))
      return Response.json({
        stockTakes: [
          ...[...drafts.values()].map(({ lines: _, generation: __, ...row }) => row),
          summary({}),
        ],
        pagination: { page: 1, pageSize: 20, total: drafts.size + 1 },
      });
    if (path.endsWith("/warehouses"))
      return Response.json({
        generation: "reviewed",
        warehouses: [
          { id: null, name: null, active: true, version: 0 },
          { id: backRoom, name: "Back room", active: true, version: 1 },
        ],
      });
    if (path.endsWith("/warehouse-stock")) {
      stockQueries.push(url.searchParams);
      return Response.json({
        warehouse: { id: null, name: null, active: true, version: 0 },
        products: balances(),
        generation: "reviewed",
        pagination: { page: 1, pageSize: 50, total: 2 },
      });
    }
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function startCount() {
  fireEvent.click(await screen.findByRole("button", { name: "New count" }));
  fireEvent.change(screen.getByLabelText("Note (optional)"), { target: { value: "Shelf B" } });
  // Not toBeEnabled: on Bun 1.4 (CI) each failed retry prints the whole DOM, which eats the
  // waitFor timeout before the warehouses load.
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Start count" }).hasAttribute("disabled")).toBe(
      false,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Start count" }));
  return screen.findByLabelText("Units of Repair serum counted");
}

test("the history lists finished counts with their difference and value", async () => {
  renderApp(<InventoryCount readCosts onEditingChange={() => {}} />);
  await screen.findByText("Count #7");
  expect(screen.getByText("Difference −2 u.")).toBeVisible();
  expect(screen.getByText(/Value/)).toBeVisible();
  fireEvent.click(screen.getByText("Count #7"));
  await screen.findByText("Repair serum");
  expect(screen.getByText("SERUM · expected 5 · counted 3 · recorded 3")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Save and finish" })).toBeNull();
});

test("costs stay hidden from people who cannot read them", async () => {
  renderApp(<InventoryCount readCosts={false} onEditingChange={() => {}} />);
  await screen.findByText("Count #7");
  expect(screen.queryByText(/Value/)).toBeNull();
});

test("a new count is a draft that lists every active product with its photo", async () => {
  const { container } = renderApp(<InventoryCount readCosts onEditingChange={() => {}} />);
  await startCount();
  const created = calls.find((call) => call.method === "PUT");
  expect(created?.body).toMatchObject({
    warehouseId: "main",
    includeEmpty: false,
    note: "Shelf B",
    version: 0,
    generation: "reviewed",
    lines: [],
  });
  expect(screen.getByText("Draft")).toBeVisible();
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    `/api/admin/inventory/products/${serum}/photo/${photo}`,
  );
  expect(screen.getByText("SERUM · expected 5 · 1 reserved")).toBeVisible();
  const query = stockQueries.at(-1);
  expect(query?.get("warehouseId")).toBe("main");
  expect(query?.get("activeOnly")).toBe("1");
  expect(query?.get("includeEmpty")).toBeNull();
});

test("the draft saves what was counted and finishing updates the stock", async () => {
  const editing = mock((_: boolean) => {});
  renderApp(<InventoryCount readCosts onEditingChange={editing} />);
  fireEvent.change(await startCount(), { target: { value: "5" } });
  expect(screen.getByText("Matches")).toBeVisible();
  fireEvent.change(screen.getByLabelText("Units of Hydrating mask counted"), {
    target: { value: "1" },
  });
  expect(screen.getByText("Difference −2")).toBeVisible();
  expect(screen.getByText("Counted: 2 · With a difference: 1")).toBeVisible();
  expect(editing).toHaveBeenLastCalledWith(true);

  fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
  await screen.findByText("Draft saved.");
  const saved = calls.filter((call) => call.method === "PUT").at(-1);
  expect(saved?.body).toMatchObject({
    version: 1,
    lines: [
      { productId: serum, counted: 5, expected: 5 },
      { productId: mask, counted: 1, expected: 3 },
    ],
  });
  await waitFor(() => expect(editing).toHaveBeenLastCalledWith(false));
  expect(screen.getByLabelText("Units of Hydrating mask counted")).toHaveValue("1");

  fireEvent.click(screen.getByRole("button", { name: "Save and finish" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Save the results and update the stock?",
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save and finish" }));
  await screen.findByText("Count finished. Stock updated.");
  const finish = calls.find((call) => call.path.endsWith("/finish"));
  expect(finish?.body).toEqual({ version: 2, generation: "reviewed" });
  expect(await screen.findByText("MASK · expected 3 · counted 1 · recorded 1")).toBeVisible();
});

test("a count below the reserved units cannot be saved or finished", async () => {
  renderApp(<InventoryCount readCosts onEditingChange={() => {}} />);
  fireEvent.change(await startCount(), { target: { value: "0" } });
  expect(screen.getByText("At least 1: they are reserved")).toBeVisible();
  expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Save and finish" })).toBeDisabled();
});

test("a draft can be deleted without touching the stock", async () => {
  renderApp(<InventoryCount readCosts onEditingChange={() => {}} />);
  await startCount();
  fireEvent.click(screen.getByRole("button", { name: "Delete draft" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete this draft?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete draft" }));
  await screen.findByText("Draft deleted.");
  expect(await screen.findByRole("button", { name: "New count" })).toBeVisible();
  expect(calls.some((call) => call.path.endsWith("/delete"))).toBe(true);
  expect(calls.some((call) => call.path.endsWith("/finish"))).toBe(false);
});
