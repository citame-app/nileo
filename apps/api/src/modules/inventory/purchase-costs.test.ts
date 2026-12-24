import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  productHistorySchema,
  productSchema,
  purchaseOrderSchema,
  reviewedInventoryProductSchema,
  stockLedgerSchema,
  stockMovementListSchema,
  stockReceiptSchema,
} from "@sob/contracts";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { mid, push } from "../../../test/sync";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let owner: Actor;
let staff: Actor;
let fixtures: Fixtures;
const call = (who: Actor | null, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who?.cookie);

async function product(extra: Record<string, unknown> = {}) {
  const response = await call(owner, "/admin/inventory/products", "POST", {
    name: "Repair shampoo",
    sku: `SHAMPOO-${crypto.randomUUID().slice(0, 8)}`,
    priceCents: 2420,
    costCents: 700,
    taxBasisPoints: 2100,
    openingStock: 10,
    idempotencyKey: crypto.randomUUID(),
    ...extra,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return reviewedInventoryProductSchema.parse(await response.json());
}
const detail = async (who: Actor, id: string) =>
  productSchema.parse(await (await call(who, `/admin/inventory/products/${id}`)).json());

async function supplier(generation: string) {
  const id = crypto.randomUUID();
  const result = await call(owner, `/admin/inventory/suppliers/${id}`, "PUT", {
    name: "Cosmetics wholesaler",
    email: null,
    phone: null,
    taxId: null,
    notes: null,
    active: true,
    generation,
    version: 0,
  });
  expect(result.status, await result.clone().text()).toBe(200);
  return id;
}

async function receive(
  generation: string,
  lines: { productId: string; quantity: number; version: number; unitCostCents?: number | null }[],
  extra: Record<string, unknown> = {},
) {
  const result = await call(owner, "/admin/inventory/receipts", "POST", {
    receivedOn: "2026-01-30",
    supplierId: null,
    invoiceReference: null,
    notes: null,
    idempotencyKey: crypto.randomUUID(),
    generation,
    actorUserId: owner.userId,
    lines,
    ...extra,
  });
  expect(result.status, await result.clone().text()).toBe(201);
  return stockReceiptSchema.parse(await result.json());
}

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "inventory_costs" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  fixtures = await seedFixtures(t.db);
  [owner, staff] = await Promise.all([
    actor(t, "owner", "costs-owner@example.com"),
    actor(t, "staff", "costs-staff@example.com"),
  ]);
});

test("delivery lines with a purchase price update the last and weighted average cost", async () => {
  const item = await product();
  const generation = item.inventoryGeneration;
  expect((await detail(owner, item.id)).costing).toEqual({
    lastCostCents: null,
    lastCostAt: null,
    averageCostCents: null,
    stockValueCents: "7000",
    unitMarginCents: 2000 - 700,
  });

  const first = await receive(generation, [
    { productId: item.id, quantity: 10, version: item.version, unitCostCents: 900 },
  ]);
  expect(first.lines[0]?.unitCostCents).toBe(900);
  let current = await detail(owner, item.id);
  // No average yet: the ten units on hand are valued at the reference cost of 7.00.
  expect(current.costing).toMatchObject({
    lastCostCents: 900,
    averageCostCents: 800,
    stockValueCents: "16000",
    unitMarginCents: 1200,
  });
  expect(current.costing?.lastCostAt).toEqual(expect.any(String));
  expect(current.costCents).toBe(700);

  await receive(generation, [
    { productId: item.id, quantity: 5, version: current.version, unitCostCents: 1100 },
  ]);
  current = await detail(owner, item.id);
  // (20 × 8.00 + 5 × 11.00) / 25 = 8.60
  expect(current.costing).toMatchObject({ lastCostCents: 1100, averageCostCents: 860 });

  // A line without a price keeps the reference cost on the delivery and leaves the averages alone.
  const plain = await receive(generation, [
    { productId: item.id, quantity: 1, version: current.version },
  ]);
  expect(plain.lines[0]?.unitCostCents).toBe(700);
  current = await detail(owner, item.id);
  expect(current.costing).toMatchObject({ lastCostCents: 1100, averageCostCents: 860 });

  const staffView = await detail(staff, item.id);
  expect(staffView.costing).toBeUndefined();
  expect(staffView.costCents).toBeUndefined();
});

test("the first priced delivery into empty stock sets the average to its price", async () => {
  const item = await product({ openingStock: 0, costCents: null });
  await receive(item.inventoryGeneration, [
    { productId: item.id, quantity: 4, version: item.version, unitCostCents: 450 },
  ]);
  expect((await detail(owner, item.id)).costing).toMatchObject({
    lastCostCents: 450,
    averageCostCents: 450,
    stockValueCents: "1800",
    unitMarginCents: 2000 - 450,
  });
});

test("supplier order lines keep their agreed cost", async () => {
  const item = await product();
  const generation = item.inventoryGeneration;
  const supplierId = await supplier(generation);
  const result = await call(owner, `/admin/inventory/orders/${crypto.randomUUID()}`, "PUT", {
    action: "save",
    supplierId,
    supplierReference: null,
    expectedOn: null,
    notes: null,
    lines: [{ productId: item.id, quantity: 3, unitCostCents: 650 }],
    version: 0,
    generation,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(result.status, await result.clone().text()).toBe(200);
  const order = purchaseOrderSchema.parse(await result.json());
  expect(order.lines[0]).toMatchObject({ quantity: 3, unitCostCents: 650 });
  const reread = purchaseOrderSchema.parse(
    await (await call(owner, `/admin/inventory/orders/${order.id}`)).json(),
  );
  expect(reread.lines[0]?.unitCostCents).toBe(650);
});

test("quick adjustments store a typed reason, and salon use records client and staff", async () => {
  const item = await product();
  const generation = item.inventoryGeneration;
  const path = `/admin/inventory/products/${item.id}/movements`;
  const base = { generation, idempotencyKey: crypto.randomUUID(), version: item.version };
  expect(
    (await call(owner, path, "POST", { ...base, kind: "consume", quantity: 1, reason: "" })).status,
  ).toBe(400);
  expect(
    (
      await call(owner, path, "POST", {
        ...base,
        kind: "receive",
        quantity: 1,
        reason: "",
        reasonCode: "gift",
        clientId: fixtures.clientId,
      })
    ).status,
  ).toBe(400);
  const broken = await call(owner, path, "POST", {
    ...base,
    kind: "consume",
    quantity: 2,
    reason: "",
    reasonCode: "breakage",
  });
  expect(broken.status, await broken.clone().text()).toBe(201);
  const afterBreak = productSchema.parse(await broken.json());
  const used = await call(owner, path, "POST", {
    generation,
    idempotencyKey: crypto.randomUUID(),
    version: afterBreak.version,
    kind: "consume",
    quantity: 1,
    reason: "Mask for the treatment",
    reasonCode: "internal_use",
    clientId: fixtures.clientId,
    staffId: fixtures.anaId,
  });
  expect(used.status, await used.clone().text()).toBe(201);

  const movements = stockMovementListSchema.parse(await (await call(owner, path)).json());
  expect(movements.movements[0]).toMatchObject({
    kind: "consume",
    quantityDelta: -1,
    reasonCode: "internal_use",
    reason: "Mask for the treatment",
    clientId: fixtures.clientId,
    staffId: fixtures.anaId,
    clientName: expect.any(String),
    staffName: expect.any(String),
  });
  expect(movements.movements[1]).toMatchObject({ reasonCode: "breakage", quantityDelta: -2 });

  const ledger = stockLedgerSchema.parse(
    await (await call(owner, "/admin/inventory/movements?reasonCode=breakage")).json(),
  );
  expect(ledger.movements.map((movement) => movement.reasonCode)).toEqual(["breakage"]);
  const withPeople = stockLedgerSchema.parse(
    await (await call(owner, "/admin/inventory/movements?reasonCode=internal_use")).json(),
  );
  expect(withPeople.movements[0]).toMatchObject({ staffId: fixtures.anaId });
});

test("queued desktop adjustments keep their typed reason", async () => {
  const item = await product();
  const id = crypto.randomUUID();
  const result = await push(t, owner, [
    {
      kind: "warehouse.adjust",
      mutationId: mid(),
      createdAt: new Date().toISOString(),
      payload: {
        id,
        productId: item.id,
        warehouseId: "main",
        kind: "consume",
        quantity: 1,
        reason: "",
        reasonCode: "expired",
        staffId: fixtures.beaId,
        version: item.version,
        reviewedOnHand: 10,
      },
    },
  ]);
  expect(result.body.results[0]).toMatchObject({ status: "applied" });
  const movements = stockMovementListSchema.parse(
    await (await call(owner, `/admin/inventory/products/${item.id}/movements`)).json(),
  );
  expect(movements.movements[0]).toMatchObject({
    id,
    reasonCode: "expired",
    staffId: fixtures.beaId,
  });
});

test("product history keeps the values before and after each change, with the user", async () => {
  const item = await product();
  const path = `/admin/inventory/products/${item.id}`;
  const update = await call(owner, path, "PATCH", {
    version: item.version,
    priceCents: 2600,
    costCents: 750,
    resellable: false,
    name: "Repair shampoo 250 ml",
  });
  expect(update.status, await update.clone().text()).toBe(200);
  const history = productHistorySchema.parse(await (await call(owner, `${path}/history`)).json());
  expect(history.entries).toHaveLength(2);
  const [latest, created] = history.entries;
  expect(created).toMatchObject({ action: "created" });
  expect(latest).toMatchObject({ action: "updated", actorName: expect.any(String) });
  expect(latest?.changes).toEqual(
    expect.arrayContaining([
      { field: "priceCents", before: 2420, after: 2600 },
      { field: "costCents", before: 700, after: 750 },
      { field: "resellable", before: true, after: false },
      { field: "name", before: "Repair shampoo", after: "Repair shampoo 250 ml" },
    ]),
  );
  const staffHistory = productHistorySchema.parse(
    await (await call(staff, `${path}/history`)).json(),
  );
  expect(staffHistory.entries[0]?.changes.map((change) => change.field)).not.toContain("costCents");
});
