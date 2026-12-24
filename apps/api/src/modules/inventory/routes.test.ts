import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  checkoutSchema,
  inventoryBrandLogoResultSchema,
  inventoryClassificationListSchema,
  inventoryNumberingSnapshotSchema,
  productListSchema,
  productPhotoVersionSchema,
  productSchema,
  purchaseOrderSchema,
  stockLedgerSchema,
  stockReceiptInputSchema,
  stockReceiptSchema,
  stockTakeListSchema,
  stockTakeSchema,
  stockTransferSchema,
  supplierSchema,
  warehouseStockSchema,
} from "@sob/contracts";
import { auditLog, retailProduct, stockMovement } from "@sob/db";
import { eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { type Actor, actor, json, seedFixtures, setupApiTest } from "../../../test/helpers";
import { mid, pull, push } from "../../../test/sync";
import { loadPrincipal } from "../../auth/principal";
import { receiveStockDocument } from "./receipts";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let owner: Actor;
let staff: Actor;
let client: Actor;
const call = (who: Actor | null, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who?.cookie);
async function product(extra: Record<string, unknown> = {}) {
  const response = await call(owner, "/admin/inventory/products", "POST", {
    name: "Repair shampoo",
    sku: "SHAMPOO-250",
    priceCents: 2000,
    costCents: 700,
    taxBasisPoints: 2100,
    openingStock: 5,
    lowStockThreshold: 2,
    idempotencyKey: crypto.randomUUID(),
    ...extra,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json()) as {
    id: string;
    name: string;
    version: number;
    stockOnHand: number;
    stockReserved: number;
    available: number;
    inventoryGeneration: string;
    costCents?: number | null;
  };
}
beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "inventory" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  await seedFixtures(t.db);
  [owner, staff, client] = await Promise.all([
    actor(t, "owner", "stock-owner@example.com"),
    actor(t, "staff", "stock-staff@example.com"),
    actor(t, "client", "stock-client@example.com"),
  ]);
});

test("owner creates catalog stock, staff see availability but not costs, clients cannot read inventory", async () => {
  const item = await product();
  expect(item).toMatchObject({ stockOnHand: 5, stockReserved: 0, available: 5, costCents: 700 });
  const listed = (await (await call(staff, "/admin/inventory/products")).json()) as {
    products: Record<string, unknown>[];
  };
  expect(listed.products).toHaveLength(1);
  expect(listed.products[0]?.costCents).toBeUndefined();
  expect(listed.products[0]?.canManage).toBe(false);
  const ownerDetail = await call(owner, `/admin/inventory/products/${item.id}`);
  expect(productSchema.parse(await ownerDetail.json()).canManage).toBe(true);
  expect((await call(client, "/admin/inventory/products")).status).toBe(403);
  expect((await call(null, "/admin/inventory/products")).status).toBe(401);
  expect(
    (
      await call(staff, "/admin/inventory/products", "POST", {
        name: "Invalid",
        sku: "BAD",
        priceCents: 100,
      })
    ).status,
  ).toBe(403);
});

test("only the owner can advance reviewed numbering, and new documents keep their allocated numbers", async () => {
  const path = "/admin/settings/inventory-numbering";
  const read = async () => {
    const response = await call(owner, path);
    expect(response.status, await response.clone().text()).toBe(200);
    return inventoryNumberingSnapshotSchema.parse(await response.json());
  };
  const item = await product();
  const supplierId = crypto.randomUUID();
  expect(
    (
      await call(owner, `/admin/inventory/suppliers/${supplierId}`, "PUT", {
        name: "Numbering supplier",
        email: null,
        phone: null,
        taxId: null,
        notes: null,
        active: true,
        generation: item.inventoryGeneration,
        version: 0,
      })
    ).status,
  ).toBe(200);
  const createOrder = async () => {
    const result = await call(owner, `/admin/inventory/orders/${crypto.randomUUID()}`, "PUT", {
      action: "save",
      supplierId,
      supplierReference: null,
      expectedOn: null,
      notes: null,
      lines: [{ productId: item.id, quantity: 1 }],
      version: 0,
      generation: item.inventoryGeneration,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(result.status, await result.clone().text()).toBe(200);
    return purchaseOrderSchema.parse(await result.json());
  };
  const old = await createOrder();
  const original = await read();
  const { nextNumber } = original.orders;
  if (nextNumber === null) throw new Error("Missing next order number");
  const request = {
    generation: original.generation,
    expectedNextNumber: nextNumber,
    nextNumber: nextNumber + 100,
  };
  const change = (who: Actor, body: unknown) => call(who, `${path}/orders`, "PUT", body);
  expect((await call(staff, path)).status).toBe(403);
  expect((await change(staff, request)).status).toBe(403);
  expect((await change(owner, { ...request, generation: "previous-replica" })).status).toBe(409);
  expect((await change(owner, { ...request, nextNumber: old.number })).status).toBe(400);
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const issuing = t.db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE public.purchase_order IN ROW EXCLUSIVE MODE`);
    locked.resolve();
    await release.promise;
  });
  try {
    await Promise.race([locked.promise, issuing]);
    expect((await change(owner, request)).status).toBe(409);
  } finally {
    release.resolve();
    await issuing;
  }
  const recent = await createOrder();
  expect(recent.number).toBe(nextNumber);
  expect((await change(owner, request)).status).toBe(409);
  const reviewed = await read();
  const applied = await change(owner, {
    ...request,
    expectedNextNumber: reviewed.orders.nextNumber,
  });
  expect(applied.status, await applied.clone().text()).toBe(200);
  expect((await createOrder()).number).toBe(request.nextNumber);
  const unchanged = purchaseOrderSchema.parse(
    await (await call(owner, `/admin/inventory/orders/${old.id}`)).json(),
  );
  expect(unchanged.number).toBe(old.number);
  const latest = await read();
  expect(latest.receipts).toEqual(original.receipts);
  expect(latest.orders).toEqual({
    lastIssuedNumber: request.nextNumber,
    nextNumber: request.nextNumber + 1,
  });
});

test("document numbering exposes narrow runtime grants and rolls back with its transaction", async () => {
  const rollback = new Error("rollback numbering test");
  const name = `numbering_runtime_${crypto.randomUUID().replaceAll("-", "")}`;
  const role = sql.identifier(name);
  const read = sql`select next_number as number from public.inventory_numbering_status('orders')`;
  const [before] = await t.db.execute<{ number: number }>(read);
  if (!before) throw new Error("Missing numbering fixture");
  await expect(
    t.db.transaction(async (tx) => {
      await tx.execute(sql`CREATE ROLE ${role} NOLOGIN`);
      const signature = "public.inventory_numbering_advance(text,integer,integer)";
      const [permissions] = await tx.execute<{ permitted: boolean }>(
        sql`select has_function_privilege(${name}::name, ${signature}::text, 'EXECUTE') as permitted`,
      );
      expect(permissions?.permitted).toBe(false);
      await tx.execute(sql`GRANT USAGE ON SCHEMA public TO ${role}`);
      await tx.execute(
        sql`GRANT EXECUTE ON FUNCTION public.inventory_numbering_status(text) TO ${role}`,
      );
      await tx.execute(
        sql`GRANT EXECUTE ON FUNCTION public.inventory_numbering_advance(text,integer,integer) TO ${role}`,
      );
      await tx.execute(sql`SET LOCAL ROLE ${role}`);
      expect(await tx.execute(read)).toEqual([before]);
      const next = before.number + 10;
      await tx.execute(
        sql`select * from public.inventory_numbering_advance('orders', ${before.number}::integer, ${next}::integer)`,
      );
      expect(await tx.execute(read)).toEqual([{ number: next }]);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  expect(await t.db.execute(read)).toEqual([before]);
});

test("numbered receipts atomically receive reviewed lines and replay without adding stock twice", async () => {
  const first = await product();
  const second = await product({ sku: "CREAM", openingStock: 1, name: "Cream" });
  const supplierId = crypto.randomUUID();
  const supplierPath = `/admin/inventory/suppliers/${supplierId}`;
  const supplier = {
    name: "Care Supplies",
    email: "account@example.org",
    phone: null,
    taxId: "SUP123",
    notes: null,
    active: true,
    version: 0,
    generation: first.inventoryGeneration,
  };
  expect((await call(staff, supplierPath, "PUT", supplier)).status).toBe(403);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await call(owner, supplierPath, "PUT", supplier);
    expect(result.status).toBe(200);
    expect(supplierSchema.parse(await result.json())).toMatchObject({ id: supplierId, version: 1 });
  }
  const base = "/admin/inventory/receipts";
  const input = {
    receivedOn: "2026-01-30",
    supplierId,
    invoiceReference: "INV-42",
    notes: null,
    idempotencyKey: crypto.randomUUID(),
    generation: first.inventoryGeneration,
    actorUserId: owner.userId,
    lines: [
      { productId: first.id.toUpperCase(), quantity: 3, version: first.version },
      { productId: second.id, quantity: 7, version: second.version },
    ],
  };
  expect((await call(client, base)).status).toBe(403);
  expect((await call(staff, "/admin/inventory/suppliers")).status).toBe(403);
  expect((await call(staff, base, "POST", input)).status).toBe(403);
  expect((await call(owner, base, "POST", { ...input, generation: "restored" })).status).toBe(409);
  expect(
    (
      await call(owner, base, "POST", {
        ...input,
        lines: [input.lines[0], { ...input.lines[0], productId: first.id }],
      })
    ).status,
  ).toBe(400);
  const overflow = {
    ...input,
    lines: [input.lines[0], { ...input.lines[1], quantity: 999999999 }],
  };
  expect((await call(owner, base, "POST", overflow)).status).toBe(409);
  const firstPath = `/admin/inventory/products/${first.id}`;
  expect(await (await call(owner, firstPath)).json()).toMatchObject({ stockOnHand: 5, version: 1 });
  expect(await (await call(owner, base)).json()).toMatchObject({ receipts: [] });

  const numbering = "/admin/settings/inventory-numbering";
  const before = inventoryNumberingSnapshotSchema.parse(
    await (await call(owner, numbering)).json(),
  );
  const next = before.receipts.nextNumber;
  if (next === null) throw new Error("Missing next receipt number");
  const assigned = next + 50;
  expect(
    (
      await call(owner, `${numbering}/receipts`, "PUT", {
        generation: before.generation,
        expectedNextNumber: next,
        nextNumber: assigned,
      })
    ).status,
  ).toBe(200);

  const results = await Promise.all([
    call(owner, base, "POST", input),
    call(owner, base, "POST", input),
  ]);
  for (const result of results) expect(result.status, await result.clone().text()).toBe(201);
  const receipt = stockReceiptSchema.parse(await results[0]!.json());
  const principal = await loadPrincipal(t.db, owner.userId);
  if (!principal) throw new Error("Missing inventory fixture owner");
  expect(
    await receiveStockDocument(t.db, stockReceiptInputSchema.parse(input), principal, "restored"),
  ).toEqual(receipt);
  expect(stockReceiptSchema.parse(await results[1]!.json())).toEqual(receipt);
  expect(receipt).toMatchObject({
    number: assigned,
    supplierId,
    supplierName: "Care Supplies",
    invoiceReference: "INV-42",
    lineCount: 2,
  });
  expect(await (await call(owner, firstPath)).json()).toMatchObject({ stockOnHand: 8, version: 2 });
  const movements = stockLedgerSchema.parse(
    await (await call(owner, "/admin/inventory/movements?kind=receive")).json(),
  );
  expect(movements.movements).toHaveLength(2);
  expect(movements.movements.every((move) => move.receiptId === receipt.id)).toBe(true);
  expect((await call(owner, base, "POST", { ...input, notes: "Different request" })).status).toBe(
    409,
  );
  expect(
    (await call(owner, base, "POST", { ...input, idempotencyKey: crypto.randomUUID() })).status,
  ).toBe(409);

  expect(
    (
      await call(owner, supplierPath, "PUT", {
        ...supplier,
        name: "Care Supply Group",
        active: false,
        version: 1,
      })
    ).status,
  ).toBe(200);
  expect(
    (await call(owner, supplierPath, "PUT", { ...supplier, name: "Stale change", version: 1 }))
      .status,
  ).toBe(409);
  expect((await call(owner, base, "POST", input)).status).toBe(201);
  const staffReceipt = stockReceiptSchema.parse(
    await (await call(staff, `${base}/${receipt.id}`)).json(),
  );
  expect(staffReceipt.supplierName).toBe("Care Supplies");
  expect(staffReceipt.lines.every((line) => line.unitCostCents === undefined)).toBe(true);
});

test("purchase orders link versioned partial receipts to stock without over-receiving or replaying movements", async () => {
  const first = await product();
  const second = await product({ sku: "PO-FIXTURE", openingStock: 1 });
  const supplierId = crypto.randomUUID();
  const supplier = {
    name: "Order test supplier",
    email: null,
    phone: null,
    taxId: null,
    notes: null,
    active: true,
    generation: first.inventoryGeneration,
    version: 0,
  };
  const supplierPath = `/admin/inventory/suppliers/${supplierId}`;
  expect((await call(owner, supplierPath, "PUT", supplier)).status).toBe(200);
  const id = crypto.randomUUID();
  const orders = "/admin/inventory/orders";
  const path = `${orders}/${id}`;
  const draft = {
    action: "save",
    supplierId,
    supplierReference: "SUP-42",
    expectedOn: "2026-02-01",
    notes: "Synthetic purchase",
    lines: [
      { productId: first.id.toUpperCase(), quantity: 6 },
      { productId: second.id, quantity: 4 },
    ],
    version: 0,
    generation: first.inventoryGeneration,
    idempotencyKey: crypto.randomUUID(),
  };
  expect((await call(client, orders)).status).toBe(403);
  expect((await call(staff, path, "PUT", draft)).status).toBe(403);
  const created = await call(owner, path, "PUT", draft);
  expect(created.status, await created.clone().text()).toBe(200);
  const pending = purchaseOrderSchema.parse(await created.json());
  expect(pending).toMatchObject({ id, status: "draft", version: 1, supplierId, receipts: [] });
  expect(purchaseOrderSchema.parse(await (await call(owner, path, "PUT", draft)).json())).toEqual(
    pending,
  );
  expect((await call(owner, path, "PUT", { ...draft, notes: "Mutated request" })).status).toBe(409);
  const place = {
    action: "order",
    version: 1,
    generation: first.inventoryGeneration,
    idempotencyKey: crypto.randomUUID(),
  };
  const ordered = purchaseOrderSchema.parse(await (await call(owner, path, "PUT", place)).json());
  expect(ordered).toMatchObject({ status: "ordered", version: 2, orderedAt: expect.any(String) });
  expect(
    (await call(owner, path, "PUT", { ...draft, version: 2, idempotencyKey: crypto.randomUUID() }))
      .status,
  ).toBe(409);
  expect(await (await call(owner, `/admin/inventory/products/${first.id}`)).json()).toMatchObject({
    stockOnHand: 5,
    version: 1,
  });
  expect(
    (
      await call(owner, supplierPath, "PUT", {
        ...supplier,
        name: "Renamed order supplier",
        active: false,
        version: 1,
      })
    ).status,
  ).toBe(200);
  const delivery = {
    supplierId,
    purchaseOrder: { id, version: 2 },
    receivedOn: "2026-02-01",
    notes: null,
    invoiceReference: "INV-PO",
    actorUserId: owner.userId,
    generation: first.inventoryGeneration,
    idempotencyKey: crypto.randomUUID(),
    lines: [{ productId: first.id, version: 1, quantity: 3 }],
  };
  const receipts = "/admin/inventory/receipts";
  expect(
    (
      await call(owner, receipts, "POST", {
        ...delivery,
        lines: [{ ...delivery.lines[0], quantity: 7 }],
      })
    ).status,
  ).toBe(409);
  const concurrent = await Promise.all([
    call(owner, receipts, "POST", delivery),
    call(owner, receipts, "POST", { ...delivery, idempotencyKey: crypto.randomUUID() }),
  ]);
  expect(concurrent.map((response) => response.status).sort()).toEqual([201, 409]);
  let latest = purchaseOrderSchema.parse(await (await call(staff, path)).json());
  expect(latest).toMatchObject({
    status: "partially_received",
    version: 3,
    receipts: [expect.any(Object)],
  });
  expect(latest.lines.map((line) => line.receivedQuantity)).toEqual([3, 0]);
  const remainder = {
    ...delivery,
    purchaseOrder: { id, version: 3 },
    idempotencyKey: crypto.randomUUID(),
    lines: [
      { productId: first.id, version: 2, quantity: 3 },
      { productId: second.id, version: 1, quantity: 4 },
    ],
  };
  const received = await call(owner, receipts, "POST", remainder);
  expect(received.status, await received.clone().text()).toBe(201);
  const dto = stockReceiptSchema.parse(await received.json());
  expect(dto).toMatchObject({ purchaseOrderId: id, supplierName: "Renamed order supplier" });
  expect(
    stockReceiptSchema.parse(await (await call(owner, receipts, "POST", remainder)).json()),
  ).toEqual(dto);
  latest = purchaseOrderSchema.parse(await (await call(owner, path)).json());
  expect(latest).toMatchObject({
    status: "received",
    version: 4,
    closedAt: expect.any(String),
    supplierName: supplier.name,
  });
  expect(latest.receipts).toHaveLength(2);
  expect(latest.lines.map((line) => line.receivedQuantity)).toEqual([6, 4]);
  expect(await (await call(owner, `/admin/inventory/products/${first.id}`)).json()).toMatchObject({
    stockOnHand: 11,
    version: 3,
  });
  expect(await (await call(owner, `/admin/inventory/products/${second.id}`)).json()).toMatchObject({
    stockOnHand: 5,
    version: 2,
  });
  expect(await (await call(staff, `${orders}?search=SUP-42&status=received`)).json()).toMatchObject(
    { orders: [expect.objectContaining({ id })] },
  );
});

test("warehouses fence reservations, receive documents and transfer atomically without changing total stock", async () => {
  const item = await product();
  const other = await product({ sku: "WAREHOUSE-SERUM", openingStock: 2 });
  const generation = item.inventoryGeneration;
  const root = "/admin/inventory";
  const warehouse = crypto.randomUUID();
  const second = crypto.randomUUID();
  const fields = { generation, version: 0, name: "Synthetic back room", active: true };
  expect((await call(client, `${root}/warehouses`)).status).toBe(403);
  expect((await call(staff, `${root}/warehouses/${warehouse}`, "PUT", fields)).status).toBe(403);
  expect((await call(owner, `${root}/warehouses/${warehouse}`, "PUT", fields)).status).toBe(200);
  expect(
    (
      await call(owner, `${root}/warehouses/${second}`, "PUT", {
        ...fields,
        name: "Synthetic cabinet",
      })
    ).status,
  ).toBe(200);
  const read = async (id: string, sku: string) => {
    const response = await call(staff, `${root}/warehouse-stock?warehouseId=${id}&search=${sku}`);
    expect(response.status, await response.clone().text()).toBe(200);
    return warehouseStockSchema.parse(await response.json()).products[0];
  };
  const cart = await call(owner, "/admin/commerce/checkouts", "POST", {
    idempotencyKey: crypto.randomUUID(),
    lines: [{ kind: "product", productId: item.id, quantity: 2 }],
  });
  expect(cart.status, await cart.clone().text()).toBe(201);
  const checkout = checkoutSchema.parse(await cart.json());
  const starting = await read("main", "SHAMPOO-250");
  expect(starting).toMatchObject({ onHand: 5, reserved: 2, version: 2 });

  const command = {
    sourceId: null,
    destinationId: warehouse,
    reason: "Replenish back room",
    generation,
    lines: [
      { productId: item.id, quantity: 3, version: 2 },
      { productId: other.id, quantity: 1, version: 1 },
    ],
  };
  const transferPath = `${root}/transfers/${crypto.randomUUID()}`;
  expect((await call(staff, transferPath, "PUT", command)).status).toBe(403);
  expect(
    (
      await call(owner, transferPath, "PUT", {
        ...command,
        lines: [{ ...command.lines[0], quantity: 4 }],
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call(owner, transferPath, "PUT", {
        ...command,
        lines: [...command.lines.slice(0, 1), { ...command.lines[1], version: 2 }],
      })
    ).status,
  ).toBe(409);
  expect(await read(warehouse, "SHAMPOO-250")).toBeUndefined();
  const attempts = await Promise.all([
    call(owner, transferPath, "PUT", command),
    call(owner, transferPath, "PUT", command),
  ]);
  for (const response of attempts) expect(response.status, await response.clone().text()).toBe(200);
  const doc = stockTransferSchema.parse(await attempts[0]?.json());
  expect(stockTransferSchema.parse(await attempts[1]?.json())).toEqual(doc);
  expect(stockTransferSchema.parse(await (await call(staff, transferPath)).json())).toEqual(doc);
  expect((await call(owner, transferPath, "PUT", { ...command, reason: "Changed" })).status).toBe(
    409,
  );
  expect(await read(warehouse, "SHAMPOO-250")).toMatchObject({
    onHand: 3,
    reserved: 0,
    version: 3,
  });
  expect(await read("main", "SHAMPOO-250")).toMatchObject({ onHand: 2, reserved: 2, version: 3 });
  const physical = await call(staff, `${root}/products/${item.id}`);
  expect(await physical.json()).toMatchObject({
    stockOnHand: 5,
    stockAllocated: 3,
    sellableAvailable: 0,
  });
  expect(
    (
      await call(owner, "/admin/commerce/checkouts", "POST", {
        idempotencyKey: crypto.randomUUID(),
        lines: [{ kind: "product", productId: item.id, quantity: 1 }],
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call(owner, `${root}/warehouses/${warehouse}`, "PUT", {
        ...fields,
        version: 1,
        active: false,
      })
    ).status,
  ).toBe(409);

  expect(
    (
      await call(owner, `${root}/products/${item.id}/movements`, "POST", {
        kind: "count",
        generation,
        quantity: 5,
        version: 3,
        reason: "Unscoped count",
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);
  const movement = {
    kind: "count",
    generation,
    quantity: 2,
    version: 3,
    warehouseId: warehouse,
    reason: "Count the room",
    idempotencyKey: crypto.randomUUID(),
  };
  expect(
    (await call(owner, `${root}/products/${item.id}/movements`, "POST", movement)).status,
  ).toBe(201);
  expect(await read(warehouse, "SHAMPOO-250")).toMatchObject({ onHand: 2, version: 4 });
  const receipt = await call(owner, `${root}/receipts`, "POST", {
    warehouseId: second,
    receivedOn: "2026-02-01",
    supplierId: null,
    invoiceReference: "WAREHOUSE-IN",
    notes: null,
    actorUserId: owner.userId,
    generation,
    idempotencyKey: crypto.randomUUID(),
    lines: [{ productId: item.id, version: 4, quantity: 5 }],
  });
  expect(receipt.status, await receipt.clone().text()).toBe(201);
  expect(stockReceiptSchema.parse(await receipt.json())).toMatchObject({
    warehouseId: second,
    warehouseName: "Synthetic cabinet",
  });
  expect(await read(second, "SHAMPOO-250")).toMatchObject({ onHand: 5, version: 5 });
  const relocated = await call(owner, `${root}/transfers/${crypto.randomUUID()}`, "PUT", {
    ...command,
    sourceId: warehouse,
    destinationId: second,
    lines: [
      { productId: item.id, quantity: 2, version: 5 },
      { productId: other.id, quantity: 1, version: 2 },
    ],
  });
  expect(relocated.status, await relocated.clone().text()).toBe(200);
  const archived = await call(owner, `${root}/warehouses/${warehouse}`, "PUT", {
    ...fields,
    version: 1,
    active: false,
  });
  expect(archived.status, await archived.clone().text()).toBe(200);
  expect(await read(second, "SHAMPOO-250")).toMatchObject({ onHand: 7, version: 6 });
  const ledger = stockLedgerSchema.parse(
    await (await call(staff, `${root}/movements?kind=transfer&warehouseId=${warehouse}`)).json(),
  );
  expect(ledger.movements).toHaveLength(4);
  expect(ledger.movements.map((row) => row.warehouseId)).toEqual(Array(4).fill(warehouse));
  expect(ledger.movements.filter((row) => row.transferId === doc.id)).toHaveLength(2);
  expect(await (await call(owner, `${root}/products/${item.id}`)).json()).toMatchObject({
    stockOnHand: 9,
    stockReserved: 2,
    stockAllocated: 7,
  });
  expect(
    (await call(owner, `/admin/commerce/checkouts/${checkout.id}/void`, "POST", {})).status,
  ).toBe(200);
  expect(await read("main", "SHAMPOO-250")).toMatchObject({ onHand: 2, reserved: 0 });
});

test("product photos are private, normalized and protected against stale writes", async () => {
  const item = await product();
  const productPath = `/admin/inventory/products/${item.id}`;
  const path = `${productPath}/photo`;
  const source = await sharp({
    create: { width: 64, height: 32, channels: 3, background: "#87556a" },
  })
    .png()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const input = { version: null, imageBase64: source.toString("base64") };
  expect((await call(staff, path, "PUT", input)).status).toBe(403);
  expect((await call(owner, path, "PUT", { ...input, imageBase64: "YWJj" })).status).toBe(400);
  const attempts = await Promise.all([
    call(owner, path, "PUT", input),
    call(owner, path, "PUT", input),
  ]);
  expect(attempts.map((result) => result.status).sort()).toEqual([200, 409]);
  const { version } = productPhotoVersionSchema.parse(await attempts.find((row) => row.ok)!.json());
  if (!version) throw new Error("Product photo creation returned no version");
  const url = `${path}/${version}`;
  expect((await call(null, url)).status).toBe(401);
  expect((await call(client, url)).status).toBe(403);
  const image = await call(staff, url);
  expect(image.headers.get("content-type")).toBe("image/jpeg");
  expect(image.headers.get("cache-control")).toBe("private, no-store");
  const metadata = await sharp(Buffer.from(await image.arrayBuffer())).metadata();
  expect(metadata).toMatchObject({ format: "jpeg", width: 32, height: 64 });
  expect(metadata.exif).toBeUndefined();
  const detail = productSchema.parse(await (await call(staff, productPath)).json());
  expect(detail.photoVersion).toBe(version);
  expect(detail.costCents).toBeUndefined();
  const list = productListSchema.parse(
    await (await call(staff, "/admin/inventory/products")).json(),
  );
  expect(list.products.find((row) => row.id === item.id)?.photoVersion).toBe(version);
  const replacement = productPhotoVersionSchema.parse(
    await (await call(owner, path, "PUT", { ...input, version })).json(),
  );
  expect(replacement.version).not.toBe(version);
  expect((await call(staff, url)).status).toBe(404);
  expect((await call(owner, path, "PUT", { version, imageBase64: null })).status).toBe(409);
  const remove = await call(owner, path, "PUT", {
    version: replacement.version,
    imageBase64: null,
  });
  expect(await remove.json()).toEqual({ version: null });
  expect((await call(staff, `${path}/${replacement.version}`)).status).toBe(404);
  expect(
    productSchema.parse(await (await call(staff, productPath)).json()).photoVersion,
  ).toBeUndefined();
});

test("a stock count lists each active product with its photo and records the counted units", async () => {
  const photographed = await product({ name: "Counted serum", sku: "COUNT-SERUM" });
  const retired = await product({ name: "Retired mask", sku: "COUNT-MASK" });
  const root = "/admin/inventory";
  const source = await sharp({
    create: { width: 16, height: 16, channels: 3, background: "#87556a" },
  })
    .png()
    .toBuffer();
  const photo = productPhotoVersionSchema.parse(
    await (
      await call(owner, `${root}/products/${photographed.id}/photo`, "PUT", {
        version: null,
        imageBase64: source.toString("base64"),
      })
    ).json(),
  );
  expect(
    (
      await call(owner, `${root}/products/${retired.id}`, "PATCH", {
        active: false,
        version: retired.version,
      })
    ).status,
  ).toBe(200);
  const list = async (query: string) => {
    const response = await call(staff, `${root}/warehouse-stock?warehouseId=main&${query}`);
    expect(response.status, await response.clone().text()).toBe(200);
    return warehouseStockSchema.parse(await response.json());
  };
  const all = await list("search=COUNT-");
  expect(all.products.map((row) => row.sku).sort()).toEqual(["COUNT-MASK", "COUNT-SERUM"]);
  expect(all.products.find((row) => row.sku === "COUNT-SERUM")?.photoVersion).toBe(
    photo.version ?? "",
  );
  expect(all.products.find((row) => row.sku === "COUNT-MASK")?.photoVersion).toBeUndefined();
  const counting = await list("search=COUNT-&activeOnly=1");
  expect(counting.products.map((row) => row.sku)).toEqual(["COUNT-SERUM"]);
  const row = counting.products[0];
  if (!row) throw new Error("The counted product is missing");
  const counted = await call(owner, `${root}/products/${row.productId}/movements`, "POST", {
    kind: "count",
    warehouseId: "main",
    quantity: 3,
    reason: "Inventory count",
    version: row.version,
    idempotencyKey: crypto.randomUUID(),
    generation: counting.generation,
  });
  expect(counted.status, await counted.clone().text()).toBe(201);
  expect((await list("search=COUNT-SERUM&activeOnly=1")).products[0]).toMatchObject({
    onHand: 3,
    version: row.version + 1,
  });
});

test("a stock take is a numbered draft until it is finished, and keeps units used while counting", async () => {
  const serum = await product({ name: "Take serum", sku: "TAKE-SERUM" });
  const mask = await product({
    name: "Take mask",
    sku: "TAKE-MASK",
    openingStock: 2,
    costCents: null,
  });
  const root = "/admin/inventory/stock-takes";
  const id = crypto.randomUUID();
  const generation = serum.inventoryGeneration;
  const draft = {
    warehouseId: "main",
    countedOn: "2026-12-10",
    includeEmpty: false,
    note: "Year-end count",
    generation,
    version: 0,
    lines: [{ productId: serum.id, counted: 3, expected: 5 }],
  };
  expect((await call(staff, `${root}/${id}`, "PUT", draft)).status).toBe(403);
  const created = await call(owner, `${root}/${id}`, "PUT", draft);
  expect(created.status, await created.clone().text()).toBe(200);
  const first = stockTakeSchema.parse(await created.json());
  expect(first).toMatchObject({
    status: "draft",
    version: 1,
    lineCount: 1,
    note: "Year-end count",
  });
  expect((await call(owner, `${root}/${id}`, "PUT", draft)).status).toBe(409);

  const saved = stockTakeSchema.parse(
    await (
      await call(owner, `${root}/${id}`, "PUT", {
        ...draft,
        version: 1,
        lines: [...draft.lines, { productId: mask.id, counted: 4, expected: 2 }],
      })
    ).json(),
  );
  expect(saved).toMatchObject({ version: 2, lineCount: 2 });
  const listed = stockTakeListSchema.parse(await (await call(staff, root)).json());
  expect(listed.stockTakes).toMatchObject([{ id, status: "draft", lineCount: 2 }]);
  expect(listed.stockTakes[0]?.differenceCostCents).toBeUndefined();

  // One serum is used while the shelf is being counted: the count must not bring it back.
  const used = await call(owner, `/admin/inventory/products/${serum.id}/movements`, "POST", {
    kind: "consume",
    quantity: 1,
    reason: "Used in a treatment",
    version: serum.version,
    idempotencyKey: crypto.randomUUID(),
    generation,
  });
  expect(used.status, await used.clone().text()).toBe(201);
  expect(
    (await call(owner, `${root}/${id}/finish`, "POST", { version: 1, generation })).status,
  ).toBe(409);
  const finished = await call(owner, `${root}/${id}/finish`, "POST", { version: 2, generation });
  expect(finished.status, await finished.clone().text()).toBe(200);
  const document = stockTakeSchema.parse(await finished.json());
  expect(document).toMatchObject({
    status: "finished",
    differenceUnits: 0,
    differenceCostCents: -1400,
    productsMissingCost: 1,
  });
  expect(document.lines.find((line) => line.productId === serum.id)).toMatchObject({
    recordedQuantity: 2,
    quantityDelta: -2,
    unitCostCents: 700,
  });
  expect(document.lines.find((line) => line.productId === mask.id)).toMatchObject({
    recordedQuantity: 4,
    quantityDelta: 2,
  });
  expect(
    productSchema.parse(await (await call(owner, `/admin/inventory/products/${serum.id}`)).json()),
  ).toMatchObject({ stockOnHand: 2 });
  const ledger = stockLedgerSchema.parse(
    await (await call(owner, "/admin/inventory/movements?kind=count")).json(),
  );
  expect(ledger.movements.map((row) => row.reason)).toEqual([
    `#${document.number} · 2026-12-10`,
    `#${document.number} · 2026-12-10`,
  ]);
  expect(
    (await call(owner, `${root}/${id}/delete`, "POST", { version: document.version, generation }))
      .status,
  ).toBe(409);
  const staffView = stockTakeSchema.parse(await (await call(staff, `${root}/${id}`)).json());
  expect(staffView.differenceCostCents).toBeUndefined();
  expect(staffView.lines[0]?.unitCostCents).toBeUndefined();

  const other = crypto.randomUUID();
  expect((await call(owner, `${root}/${other}`, "PUT", { ...draft, lines: [] })).status).toBe(200);
  expect(
    (await call(owner, `${root}/${other}/finish`, "POST", { version: 1, generation })).status,
  ).toBe(409);
  expect(
    (await call(owner, `${root}/${other}/delete`, "POST", { version: 1, generation })).status,
  ).toBe(204);
  expect((await call(owner, `${root}/${other}`)).status).toBe(404);
});

test("brand logos are private, survive sync replay and reject revisions from before removal", async () => {
  const cataloguePath = "/admin/inventory/classifications";
  const catalogue = async () =>
    inventoryClassificationListSchema.parse(await (await call(staff, cataloguePath)).json());
  const { generation } = await catalogue();
  const brandId = crypto.randomUUID();
  const categoryId = crypto.randomUUID();
  for (const [id, kind] of [
    [brandId, "brand"],
    [categoryId, "category"],
  ]) {
    expect(
      (
        await call(owner, `${cataloguePath}/${id}`, "PUT", {
          kind,
          name: "Demo",
          parentId: null,
          active: true,
          position: 0,
          version: 0,
          generation,
        })
      ).status,
    ).toBe(200);
  }
  const logoPath = `${cataloguePath}/${brandId}/logo`;
  const raster = await sharp({
    create: { width: 48, height: 32, channels: 3, background: "#87556a" },
  })
    .png()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const input = { version: null, imageBase64: raster.toString("base64"), generation };
  expect((await call(staff, logoPath, "PUT", input)).status).toBe(403);
  expect((await call(owner, `${cataloguePath}/${categoryId}/logo`, "PUT", input)).status).toBe(404);
  expect(
    (await call(owner, logoPath, "PUT", { ...input, generation: "other-generation" })).status,
  ).toBe(409);
  expect((await call(owner, logoPath, "PUT", { ...input, imageBase64: "YWJj" })).status).toBe(400);

  const attempts = await Promise.all([
    call(owner, logoPath, "PUT", input),
    call(owner, logoPath, "PUT", input),
  ]);
  expect(attempts.map((result) => result.status).sort()).toEqual([200, 409]);
  const saved = attempts.find((row) => row.ok);
  if (!saved) throw new Error("Brand logo creation failed");
  const logo = inventoryBrandLogoResultSchema.parse(await saved.json());
  if (!logo) throw new Error("Brand logo save returned no logo");
  expect(logo.present).toBe(true);
  expect((await catalogue()).entries.find((row) => row.id === brandId)).toMatchObject({
    logo,
    version: 1,
  });
  const imagePath = `${logoPath}/${logo.version}`;
  expect((await call(null, imagePath)).status).toBe(401);
  expect((await call(client, imagePath)).status).toBe(403);
  const image = await call(staff, imagePath);
  expect(image.headers.get("cache-control")).toBe("private, no-store");
  const metadata = await sharp(Buffer.from(await image.arrayBuffer())).metadata();
  expect(metadata).toMatchObject({ format: "jpeg", width: 32, height: 48 });
  expect(metadata.exif).toBeUndefined();

  const before = await pull(t, owner);
  const remove = {
    mutationId: mid(),
    createdAt: new Date().toISOString(),
    kind: "inventory.brand_logo",
    payload: { id: brandId, version: logo.version, imageBase64: null },
  };
  expect((await push(t, staff, [{ ...remove, mutationId: mid() }])).body.results[0]).toMatchObject({
    status: "rejected",
    reason: "forbidden",
  });
  const applied = (await push(t, owner, [remove])).body.results[0];
  if (applied?.status !== "applied") throw new Error("Brand logo sync did not apply");
  expect(applied).toMatchObject({ status: "applied", appliedSeq: expect.any(Number) });
  expect((await push(t, owner, [remove])).body.results[0]).toEqual({
    ...applied,
    replayed: true,
  });
  expect((await pull(t, owner, { since: before.headSeq })).refresh).toContain("commerce");
  expect((await call(staff, imagePath)).status).toBe(404);
  expect((await catalogue()).entries.find((row) => row.id === brandId)).toMatchObject({
    version: 1,
    logo: { version: expect.any(String), present: false },
  });
  expect((await call(owner, logoPath, "PUT", input)).status).toBe(409);
});

test("offline inventory documents write one receipt and emit commerce acknowledgments", async () => {
  const first = await product();
  const second = await product({ sku: "SECOND", openingStock: 1 });
  const supplierId = crypto.randomUUID();
  const supplier = {
    kind: "supplier.save",
    mutationId: mid(),
    createdAt: new Date().toISOString(),
    payload: {
      id: supplierId,
      name: "Native supplier",
      email: null,
      phone: null,
      taxId: null,
      notes: null,
      active: true,
      version: 0,
    },
  };
  const receiptId = crypto.randomUUID();
  const receipt = {
    kind: "stock.receipt",
    mutationId: mid(),
    createdAt: new Date().toISOString(),
    payload: {
      id: receiptId,
      receivedOn: "2026-01-30",
      supplierId,
      invoiceReference: "Native-2",
      notes: null,
      actorUserId: owner.userId,
      lines: [
        { productId: first.id, version: first.version, quantity: 2 },
        { productId: second.id, version: second.version, quantity: 4 },
      ],
    },
  };
  const before = await pull(t, owner);
  expect((await push(t, staff, [{ ...receipt, mutationId: mid() }])).body.results[0]).toMatchObject(
    { status: "rejected", reason: "forbidden" },
  );
  const wrong = {
    ...receipt,
    mutationId: mid(),
    payload: { ...receipt.payload, actorUserId: client.userId },
  };
  expect((await push(t, owner, [wrong])).body.results[0]).toMatchObject({
    status: "rejected",
    reason: "forbidden",
  });
  const applied = await push(t, owner, [supplier, receipt]);
  expect(applied.body.results).toEqual([
    expect.objectContaining({ status: "applied", appliedSeq: expect.any(Number) }),
    expect.objectContaining({ status: "applied", appliedSeq: expect.any(Number) }),
  ]);
  expect((await push(t, owner, [receipt])).body.results[0]).toMatchObject({
    status: "applied",
    replayed: true,
  });
  expect((await push(t, owner, [{ ...receipt, mutationId: mid() }])).body.results[0]).toMatchObject(
    { status: "applied" },
  );
  expect((await pull(t, owner, { since: before.headSeq })).refresh).toContain("commerce");
  const response = await call(owner, `/admin/inventory/receipts/${receiptId}`);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(stockReceiptSchema.parse(body)).toMatchObject({ id: receiptId, supplierId, lineCount: 2 });
  expect(body).toHaveProperty("generation", first.inventoryGeneration);
  const createAgain = {
    ...receipt,
    mutationId: mid(),
    payload: { ...receipt.payload, id: crypto.randomUUID() },
  };
  expect((await push(t, owner, [createAgain])).body.results[0]).toMatchObject({
    status: "rejected",
    reason: "conflict",
  });
  const detail = await call(owner, `/admin/inventory/products/${first.id}`);
  expect(await detail.json()).toMatchObject({ stockOnHand: 7, version: 2 });
});

test("desktop photo writes are private, replay safely and emit a commerce refresh", async () => {
  const item = await product();
  const path = `/admin/inventory/products/${item.id}`;
  const raster = await sharp({
    create: { width: 32, height: 32, channels: 3, background: "#87556a" },
  })
    .png()
    .toBuffer();
  const create = {
    mutationId: mid(),
    createdAt: new Date().toISOString(),
    kind: "product.photo",
    payload: { id: item.id, version: null, imageBase64: raster.toString("base64") },
  };
  const before = await pull(t, owner);
  expect((await push(t, staff, [{ ...create, mutationId: mid() }])).body.results[0]).toMatchObject({
    status: "rejected",
    reason: "forbidden",
  });
  expect((await push(t, owner, [create])).body.results[0]).toMatchObject({
    status: "applied",
    appliedSeq: expect.any(Number),
  });
  expect((await push(t, owner, [create])).body.results[0]).toMatchObject({
    status: "applied",
    replayed: true,
  });
  expect((await pull(t, owner, { since: before.headSeq })).refresh).toContain("commerce");
  const created = productSchema.parse(await (await call(staff, path)).json());
  expect(created).toMatchObject({
    version: item.version,
    stockOnHand: item.stockOnHand,
  });
  const photoVersion = productPhotoVersionSchema.parse({ version: created.photoVersion }).version;
  if (!photoVersion) throw new Error("Stock photo was not attached to the product");
  const imagePath = `${path}/photo/${photoVersion}`;
  const image = await call(staff, imagePath);
  expect(image.status, image.ok ? undefined : await image.clone().text()).toBe(200);
  expect(image.headers.get("cache-control")).toBe("private, no-store");
  expect((await call(client, imagePath)).status).toBe(403);
  expect((await push(t, owner, [{ ...create, mutationId: mid() }])).body.results[0]).toMatchObject({
    status: "rejected",
    reason: "conflict",
  });
  const remove = {
    ...create,
    mutationId: mid(),
    payload: {
      id: item.id,
      version: photoVersion,
      imageBase64: null,
    },
  };
  expect((await push(t, owner, [remove])).body.results[0]).toMatchObject({
    status: "applied",
    appliedSeq: expect.any(Number),
  });
  expect((await call(staff, imagePath)).status).toBe(404);
});

test("package content is optional, versioned and independent of stock", async () => {
  const item = await product();
  const path = `/admin/inventory/products/${item.id}`;
  const read = async () => productSchema.parse(await (await call(staff, path)).json());
  expect((await read()).packageContent).toBeNull();
  const invalid = await call(owner, path, "PATCH", {
    version: item.version,
    packageContent: { quantity: "0", unit: "ml" },
  });
  expect(invalid.status).toBe(400);
  expect(
    (
      await call(owner, path, "PATCH", {
        version: item.version,
        packageContent: { quantity: "12.5", unit: "m\u0000l" },
      })
    ).status,
  ).toBe(400);
  const input = { version: item.version, packageContent: { quantity: "12.50", unit: "ml" } };
  expect((await call(staff, path, "PATCH", input)).status).toBe(403);
  expect((await call(owner, path, "PATCH", input)).status).toBe(200);
  expect((await call(owner, path, "PATCH", input)).status).toBe(409);
  const saved = await read();
  expect(saved).toMatchObject({
    packageContent: { quantity: "12.5", unit: "ml" },
    stockOnHand: 5,
    stockReserved: 0,
  });
  expect(
    (await call(owner, path, "PATCH", { version: saved.version, name: "Updated" })).status,
  ).toBe(200);
  const renamed = await read();
  expect(renamed.packageContent).toEqual(saved.packageContent);
  expect(
    (await call(owner, path, "PATCH", { version: renamed.version, packageContent: null })).status,
  ).toBe(200);
  expect(await read()).toMatchObject({ packageContent: null, stockOnHand: 5 });
});

test("product creation replays the same package content without adding stock twice", async () => {
  const fields = {
    idempotencyKey: crypto.randomUUID(),
    packageContent: { quantity: "12,500", unit: "ml" },
  };
  const first = await product(fields);
  const replay = await product({ ...fields, packageContent: { quantity: "12.5", unit: "ml" } });
  expect(replay).toMatchObject({
    id: first.id,
    stockOnHand: 5,
    packageContent: { quantity: "12.5", unit: "ml" },
  });
});
test("inventory reports and downloads use all filtered rows with exact values and role-based costs", async () => {
  const known = await product({
    name: '=HYPERLINK("example")',
    category: "Hair",
    costCents: 999999999,
    openingStock: 999999999,
    packageContent: { quantity: "12.50", unit: "ml" },
  });
  await t.db.update(retailProduct).set({ stockReserved: 2 }).where(eq(retailProduct.id, known.id));
  await product({ sku: "UNKNOWN", category: "Hair", costCents: null, openingStock: 1 });
  await product({ sku: "OTHER", category: "Skin" });
  await t.db.insert(retailProduct).values(
    Array.from({ length: 500 }, (_, index) => ({
      name: "Shared name across export batches",
      sku: `BATCH-${index}`,
      updatedAt: sql`${"2026-07-03T12:00:00." + (123001 + index) + "Z"}::timestamptz`,
      category: "Hair",
      priceCents: 0,
      idempotencyKey: crypto.randomUUID(),
      requestHash: "synthetic-export-test",
    })),
  );
  const productsPath = "/admin/inventory/products";
  const filters = "?category=Hair&pageSize=1&page=2";
  const report = await call(owner, `${productsPath}/report${filters}`);
  expect(report.status).toBe(200);
  const counts = {
    products: 502,
    onHand: 1000000000,
    reserved: 2,
    lowStockProducts: 501,
  };
  expect(await report.json()).toEqual({
    ...counts,
    valuation: { currency: "EUR", knownCostCents: "999999998000000001", productsMissingCost: 1 },
  });
  expect(await (await call(staff, `${productsPath}/report${filters}`)).json()).toEqual(counts);
  expect((await call(client, `${productsPath}/report${filters}`)).status).toBe(403);

  const csv = await call(owner, `${productsPath}/export${filters}`);
  expect(csv.status).toBe(200);
  expect(csv.headers.get("content-disposition")).toContain("attachment");
  expect(csv.headers.get("cache-control")).toBe("private, no-store");
  const lines = (await csv.text()).trimEnd().split("\r\n");
  expect(lines).toHaveLength(503);
  expect(new Set(lines.slice(1).map((line) => line.split(",")[0])).size).toBe(502);
  expect(lines[0]).toContain('"known_stock_value_cents"');
  expect(lines.some((line) => line.includes(`"'=HYPERLINK(""example"")"`))).toBe(true);
  expect(lines[0]).toEndWith('"package_content_quantity","package_content_unit"');
  expect(lines.some((line) => line.endsWith('"999999998000000001","12.5","ml"'))).toBe(true);
  expect(lines.some((line) => line.startsWith('"OTHER"'))).toBe(false);
  const staffCsv = await (await call(staff, `${productsPath}/export${filters}`)).text();
  expect(staffCsv).not.toContain("unit_cost_cents");
  expect(staffCsv).not.toContain("999999998000000001");
  expect(staffCsv).toContain('"12.5","ml"');
  const head = await call(staff, `${productsPath}/export${filters}`, "HEAD");
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect((await call(client, `${productsPath}/export${filters}`)).status).toBe(403);

  await t.db.execute(sql`
    update retail_product set updated_at = '2026-07-03T12:00:00.123501Z'
    where category = 'Hair' and sku not like 'BATCH-%'
  `);
  const sorted = "?category=Hair&sort=updated_desc&pageSize=2";
  const first = productListSchema.parse(await (await call(owner, productsPath + sorted)).json());
  const second = productListSchema.parse(
    await (await call(owner, productsPath + sorted + "&page=2")).json(),
  );
  const sku = (result: { products: { sku: string }[] }) => result.products.map((row) => row.sku);
  expect(new Set(sku(first))).toEqual(new Set(["SHAMPOO-250", "UNKNOWN"]));
  expect(sku(second)).toEqual(["BATCH-499", "BATCH-498"]);
  const sortedCsv = await (await call(owner, `${productsPath}/export${sorted}&page=2`)).text();
  const exported = sortedCsv
    .trimEnd()
    .split("\r\n")
    .slice(1)
    .map((line) => line.split(",")[0]);
  expect(exported).toEqual(
    [...sku(first), ...Array.from({ length: 500 }, (_, index) => `BATCH-${499 - index}`)].map(
      (value) => `"${value}"`,
    ),
  );
  const byName = productListSchema.parse(
    await (await call(owner, `${productsPath}?category=Hair&sort=name_desc&pageSize=1`)).json(),
  );
  expect(byName.products[0]?.name).toBe("Shared name across export batches");
  const byAvailable = productListSchema.parse(
    await (await call(staff, `${productsPath}?category=Hair&sort=stock_asc&pageSize=1`)).json(),
  );
  expect(byAvailable.products[0]?.available).toBe(0);
  expect((await call(owner, `${productsPath}?sort=unit_cost`)).status).toBe(400);
});

test("movement CSV keeps microsecond cursors, matches both filters and hides restricted costs", async () => {
  const item = await product();
  await t.db.insert(stockMovement).values(
    Array.from({ length: 501 }, (_, index) => ({
      productId: item.id,
      quantityDelta: -1,
      kind: "consume",
      reason: "=2+2 inventory test",
      unitCostCents: 321,
      idempotencyKey: `export-test-${index + 1}`,
      requestHash: "synthetic-export-test",
      createdAt: sql`${"2026-03-09T12:00:00." + String(index + 1).padStart(6, "0") + "Z"}::timestamptz`,
    })),
  );
  const common = "/admin/inventory/movements";
  const filters = "?kind=consume&search=inventory%20test&pageSize=1&page=2";
  const list = await call(owner, common + filters);
  expect(list.headers.get("cache-control")).toBe("private, no-store");
  expect(await list.json()).toMatchObject({
    pagination: { total: 501 },
    movements: [{ kind: "consume", unitCostCents: 321 }],
  });
  const response = await call(owner, `${common}/export${filters}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-disposition")).toContain("nileo-stock-movements.csv");
  const [heading, ...rows] = (await response.text()).trimEnd().split("\r\n");
  expect(heading).toContain("unit_cost_cents");
  expect(rows).toHaveLength(501);
  expect(new Set(rows.map((row) => row.split(",")[1])).size).toBe(501);
  expect(rows[0]).toStartWith('"2026-03-09T12:00:00.000501Z"');
  expect(rows.at(-1)).toStartWith('"2026-03-09T12:00:00.000001Z"');
  expect(
    rows.every((row) => row.includes(`"'=2+2 inventory test"`) && row.includes(',"321",')),
  ).toBe(true);
  const missing = await call(owner, `${common}/export?kind=opening&search=inventory%20test`);
  expect((await missing.text()).trimEnd().split("\r\n")).toHaveLength(1);
  const staffCsv = await (await call(staff, `${common}/export${filters}`)).text();
  expect(staffCsv).not.toContain("unit_cost_cents");
  expect(staffCsv.trimEnd().split("\r\n")).toHaveLength(502);
  const staffList = stockLedgerSchema.parse(await (await call(staff, common + filters)).json());
  expect(staffList.movements).toHaveLength(1);
  expect(staffList.movements[0]).not.toHaveProperty("unitCostCents");
  expect((await call(client, common + filters)).status).toBe(403);
  expect((await call(client, `${common}/export${filters}`)).status).toBe(403);
});

test("ledger pages and CSV exclude both later and earlier-started transactions that commit after opening", async () => {
  const item = await product();
  const add = async (sequence: number, micros: number, db: Pick<typeof t.db, "execute"> = t.db) =>
    db.execute(sql`
      insert into stock_movement (
        id, product_id, quantity_delta, kind, reason, idempotency_key, request_hash, created_at
      ) values (
        ${`00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`}::uuid,
        ${item.id}::uuid, -1, 'consume', ${`Anchored ledger ${sequence}`},
        ${`anchor-test-${sequence}`}, 'synthetic',
        '2026-03-09T12:00:00Z'::timestamptz + ${micros} * interval '1 microsecond'
      )
    `);
  await add(1, 1);
  const path = "/admin/inventory/movements";
  const filters = "search=Anchored%20ledger&kind=consume&pageSize=1";
  const inserted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const late = t.db.transaction(async (tx) => {
    await add(4, 0, tx);
    inserted.resolve();
    await release.promise;
  });
  let anchor: string;
  try {
    await Promise.race([inserted.promise, late]);
    await add(2, 2);
    const first = stockLedgerSchema.parse(await (await call(owner, `${path}?${filters}`)).json());
    expect(first).toMatchObject({
      movements: [{ reason: "Anchored ledger 2" }],
      hasNewer: false,
    });
    if (!first.anchor) throw new Error("Expected a stock history anchor");
    expect(first.anchor).toMatch(/^[A-Za-z0-9_-]+~\d+$/);
    anchor = first.anchor;
    await add(3, 2);
  } finally {
    release.resolve();
    await late;
  }
  expect(
    await (await call(owner, `${path}?${filters}&page=2&anchor=${anchor}`)).json(),
  ).toMatchObject({
    movements: [{ reason: "Anchored ledger 1" }],
    pagination: { total: 2 },
    hasNewer: true,
  });
  expect(await (await call(owner, `${path}?${filters}&anchor=${anchor}`)).json()).toMatchObject({
    movements: [{ reason: "Anchored ledger 2" }],
  });
  expect(await (await call(owner, `${path}?${filters}`)).json()).toMatchObject({
    movements: [{ reason: "Anchored ledger 3" }],
    pagination: { total: 4 },
  });
  const csv = await (await call(owner, `${path}/export?${filters}&anchor=${anchor}`)).text();
  expect(csv).toContain("Anchored ledger 2");
  expect(csv).toContain("Anchored ledger 1");
  expect(csv).not.toContain("Anchored ledger 3");
  expect(csv).not.toContain("Anchored ledger 4");
  expect((await call(owner, `${path}?${filters}&anchor=invalid`)).status).toBe(400);
  expect((await call(owner, `${path}?${filters}&anchor=initial~9223372036854775808`)).status).toBe(
    400,
  );
  for (const endpoint of [path, `${path}/export`]) {
    const stale = await call(owner, `${endpoint}?${filters}&anchor=previous-generation~1`);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "sync_generation_changed" } });
  }
});

test("stock receipts, usage, counts and version conflicts are auditable and idempotent", async () => {
  const item = await product();
  const key = crypto.randomUUID();
  const body = {
    kind: "receive",
    quantity: 3,
    reason: "Supplier delivery",
    version: item.version,
    idempotencyKey: key,
    generation: item.inventoryGeneration,
  };
  const first = await call(owner, `/admin/inventory/products/${item.id}/movements`, "POST", body);
  expect(first.status).toBe(201);
  expect(await first.json()).toMatchObject({ stockOnHand: 8 });
  expect(
    (await call(owner, `/admin/inventory/products/${item.id}/movements`, "POST", body)).status,
  ).toBe(201);
  expect(
    (
      await call(owner, `/admin/inventory/products/${item.id}/movements`, "POST", {
        ...body,
        quantity: 4,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call(owner, `/admin/inventory/products/${item.id}`, "PATCH", {
        version: item.version,
        priceCents: 2200,
      })
    ).status,
  ).toBe(409);
  const view = (await (
    await call(owner, `/admin/inventory/products/${item.id}`)
  ).json()) as typeof item;
  expect(
    (
      await call(owner, `/admin/inventory/products/${item.id}/movements`, "POST", {
        kind: "consume",
        quantity: 9,
        reason: "Salon use",
        version: view.version,
        generation: view.inventoryGeneration,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call(owner, `/admin/inventory/products/${item.id}/movements`, "POST", {
        kind: "count",
        quantity: 2,
        reason: "Physical count",
        version: view.version,
        generation: view.inventoryGeneration,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(201);
  const low = (await (await call(owner, "/admin/inventory/products?lowStock=true")).json()) as {
    products: unknown[];
  };
  expect(low.products).toHaveLength(1);
});

test("a reviewed inventory generation fences stock writes without changing their replay key", async () => {
  const item = await product();
  const path = `/admin/inventory/products/${item.id}`;
  const current = productSchema.parse(await (await call(owner, path)).json());
  const generation = current.inventoryGeneration;
  expect(generation).toBeTruthy();
  const command = {
    kind: "receive",
    quantity: 1,
    version: item.version,
    reason: "Reviewed delivery",
    idempotencyKey: crypto.randomUUID(),
  };
  const wrong = await call(owner, `${path}/movements`, "POST", {
    ...command,
    generation: `old-${crypto.randomUUID()}`,
  });
  expect(wrong.status).toBe(409);
  expect(await wrong.json()).toMatchObject({ error: { code: "sync_generation_changed" } });
  expect(await (await call(owner, path)).json()).toMatchObject({ stockOnHand: 5 });
  const wrongAccount = await call(owner, `${path}/movements`, "POST", {
    ...command,
    generation,
    actorUserId: staff.userId,
  });
  expect(wrongAccount.status).toBe(403);
  expect((await call(owner, `${path}/movements`, "POST", command)).status).toBe(400);
  expect(
    (
      await call(owner, `${path}/movements`, "POST", {
        ...command,
        generation,
        actorUserId: owner.userId,
      })
    ).status,
  ).toBe(201);
  const replay = await call(owner, `${path}/movements`, "POST", { ...command, generation });
  expect(replay.status).toBe(201);
  expect(await replay.json()).toMatchObject({ stockOnHand: 6, inventoryGeneration: generation });
  expect(await (await call(owner, `${path}/movements`)).json()).toMatchObject({
    inventoryGeneration: generation,
    pagination: { total: 2 },
  });
});
test("catalog identifiers are unique, edits preserve booked prices and archived products remain in history", async () => {
  const item = await product();
  expect(
    (
      await call(owner, "/admin/inventory/products", "POST", {
        name: "Duplicate",
        sku: "shampoo-250",
        priceCents: 1,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);
  const changed = await call(owner, `/admin/inventory/products/${item.id}`, "PATCH", {
    version: item.version,
    active: false,
  });
  expect(changed.status).toBe(200);
  expect(
    (
      (await (await call(owner, "/admin/inventory/products?active=inactive")).json()) as {
        products: unknown[];
      }
    ).products,
  ).toHaveLength(1);
  expect(
    (
      (await (await call(owner, "/admin/inventory/products?active=active")).json()) as {
        products: unknown[];
      }
    ).products,
  ).toHaveLength(0);
});

test("catalog metadata, internal-use sales guard, facets and paginated stock ledger", async () => {
  const item = await product({
    sku: undefined,
    category: "Hair",
    brand: "Studio",
    targetStock: 12,
    resellable: false,
    description: "Backbar only",
  });
  const view = await (await call(owner, `/admin/inventory/products/${item.id}`)).json();
  expect(view).toMatchObject({
    category: "Hair",
    brand: "Studio",
    targetStock: 12,
    resellable: false,
    description: "Backbar only",
  });
  expect((view as { sku: string }).sku).toMatch(/^SKU-/);
  expect(await (await call(staff, "/admin/inventory/facets")).json()).toEqual({
    categories: ["Hair"],
    brands: ["Studio"],
  });
  expect(
    await (await call(owner, "/admin/inventory/products?resellable=true")).json(),
  ).toMatchObject({ products: [], pagination: { total: 0 } });
  expect(
    await (await call(owner, "/admin/inventory/products?category=Hair&brand=Studio")).json(),
  ).toMatchObject({ pagination: { total: 1 } });
  const sale = await call(owner, "/admin/commerce/checkouts", "POST", {
    lines: [{ kind: "product", productId: item.id, quantity: 1 }],
    idempotencyKey: crypto.randomUUID(),
  });
  expect(sale.status).toBe(409);
  const ledger = (await (
    await call(staff, "/admin/inventory/movements?kind=opening&search=Repair&pageSize=1")
  ).json()) as { movements: Record<string, unknown>[]; pagination: { total: number } };
  expect(ledger.pagination.total).toBe(1);
  expect(ledger.movements[0]).toMatchObject({
    productName: "Repair shampoo",
    quantityDelta: 5,
    kind: "opening",
  });
  expect(ledger.movements[0]?.unitCostCents).toBeUndefined();
  expect((await call(client, "/admin/inventory/movements")).status).toBe(403);
});

test("sync replays only the exact reviewed stock count and preserves its physical target", async () => {
  const item = await product();
  const id = crypto.randomUUID();
  const path = `/admin/inventory/stock-adjustments/${id}`;
  const count = {
    kind: "warehouse.adjust",
    mutationId: mid(),
    createdAt: new Date().toISOString(),
    payload: {
      id,
      productId: item.id,
      warehouseId: "main",
      kind: "count",
      quantity: 3,
      reason: "Reviewed physical count",
      version: item.version,
      reviewedOnHand: 5,
    },
  };
  expect((await push(t, staff, [{ ...count, mutationId: mid() }])).body.results[0]).toMatchObject({
    status: "rejected",
    reason: "forbidden",
  });
  expect((await push(t, owner, [count])).body.results[0]).toMatchObject({
    status: "applied",
    appliedSeq: expect.any(Number),
  });
  expect((await push(t, owner, [{ ...count, mutationId: mid() }])).body.results[0]).toMatchObject({
    status: "applied",
  });
  const differentReview = {
    ...count,
    mutationId: mid(),
    payload: { ...count.payload, reviewedOnHand: 4 },
  };
  expect((await push(t, owner, [differentReview])).body.results[0]).toMatchObject({
    status: "rejected",
    reason: "invalid_state",
  });
  expect((await call(client, path)).status).toBe(403);
  const reader = await call(staff, path);
  expect(reader.status).toBe(200);
  const movement = await reader.json();
  expect(movement).toMatchObject({
    id,
    productId: item.id,
    kind: "count",
    quantityDelta: -2,
    review: { version: item.version, onHand: 5, quantity: 3 },
  });
  expect(movement).not.toHaveProperty("unitCostCents");
  const current = await call(owner, `/admin/inventory/products/${item.id}`);
  expect(productSchema.parse(await current.json()).stockOnHand).toBe(3);
});

test("legacy product labels reuse the first Unicode spelling of the category and brand", async () => {
  const first = await product({ category: "КРЕМ", brand: "TŌNICO" });
  const second = await product({ sku: "TONIC", category: "крем", brand: "tōnico" });
  const root = "/admin/inventory/classifications";
  const list = inventoryClassificationListSchema.parse(await (await call(owner, root)).json());
  expect(list.entries.map((entry) => entry.name).sort()).toEqual(["TŌNICO", "КРЕМ"]);
  for (const entry of list.entries) {
    const filter = entry.kind === "category" ? "categoryId" : "brandId";
    const result = await call(owner, `/admin/inventory/products?${filter}=${entry.id}`);
    const { products } = productListSchema.parse(await result.json());
    expect(products.map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
  }
});

test("reviewed classifications preserve existing labels, product stock and historical assignments", async () => {
  const legacy = await product({ category: "Imported Hair", brand: "Imported Brand" });
  const root = "/admin/inventory/classifications";
  const caseVariant = await product({
    sku: "CASE-ALIAS",
    category: "imported hair",
    brand: "imported brand",
  });
  const initial = inventoryClassificationListSchema.parse(await (await call(staff, root)).json());
  const parent = initial.entries.find((entry: { name: string }) => entry.name === "Imported Hair");
  const maker = initial.entries.find((entry: { name: string }) => entry.name === "Imported Brand");
  if (!parent || !maker) throw new Error("Product labels were not indexed");
  const childId = crypto.randomUUID();
  const newParentId = crypto.randomUUID();
  const generation = initial.generation;
  const fields = {
    kind: "category",
    name: "Colour",
    active: true,
    position: 0,
    generation,
    version: 0,
  };
  expect((await call(client, root)).status).toBe(403);
  expect(
    (await call(staff, `${root}/${childId}`, "PUT", { ...fields, parentId: parent.id })).status,
  ).toBe(403);
  expect(
    (await call(owner, `${root}/${childId}`, "PUT", { ...fields, parentId: maker.id })).status,
  ).toBe(409);
  expect(
    (
      await call(owner, `${root}/${newParentId}`, "PUT", {
        ...fields,
        name: "Care",
        parentId: null,
      })
    ).status,
  ).toBe(200);
  const payload = {
    id: childId,
    kind: "category",
    name: "Colour",
    active: true,
    position: 0,
    version: 0,
    parentId: parent.id,
  };
  const save = {
    kind: "inventory.classification_save",
    mutationId: mid(),
    createdAt: new Date().toISOString(),
    payload,
  };
  expect((await push(t, owner, [save])).body.results[0]).toMatchObject({
    status: "applied",
    appliedSeq: expect.any(Number),
  });
  const group = productListSchema.parse(
    await (
      await call(owner, `/admin/inventory/products?categoryId=${parent.id}&brandId=${maker.id}`)
    ).json(),
  );
  expect(group.products.map((row) => row.id).sort()).toEqual([legacy.id, caseVariant.id].sort());
  const assignment = { categoryId: parent.id, subcategoryId: childId, brandId: maker.id };
  const path = `/admin/inventory/products/${legacy.id}`;
  const placed = await call(owner, path, "PATCH", {
    version: legacy.version,
    classification: assignment,
  });
  expect(placed.status).toBe(200);
  expect(productSchema.parse(await placed.json())).toMatchObject({
    classification: assignment,
    category: "Imported Hair",
    stockOnHand: 5,
  });
  const moved = await call(owner, `${root}/${childId}`, "PUT", {
    ...fields,
    version: 1,
    parentId: newParentId,
  });
  expect(moved.status).toBe(200);
  const relocated = productSchema.parse(await (await call(owner, path)).json());
  expect(relocated).toMatchObject({
    classification: { ...assignment, categoryId: newParentId },
    category: "Care",
    stockOnHand: 5,
    version: legacy.version + 2,
  });
  expect(
    (await call(owner, path, "PATCH", { version: legacy.version + 1, name: "Stale change" }))
      .status,
  ).toBe(409);
  const filtered = productListSchema.parse(
    await (await call(owner, `/admin/inventory/products?subcategoryId=${childId}`)).json(),
  );
  expect(filtered.products.map((row) => row.id)).toEqual([legacy.id]);
  const preserved = await call(owner, path, "PATCH", {
    version: relocated.version,
    name: "Legacy edit",
    category: "Care",
    brand: "Imported Brand",
  });
  expect(preserved.status).toBe(200);
  expect(productSchema.parse(await preserved.json()).classification).toMatchObject({
    subcategoryId: childId,
  });
  expect(
    (
      await call(owner, `${root}/${maker.id}`, "PUT", {
        ...fields,
        kind: "brand",
        name: maker.name,
        active: false,
        parentId: null,
        version: maker.version,
      })
    ).status,
  ).toBe(200);
  const withUnlinkedBrand = await product({ sku: "ARCHIVED-LABEL", brand: maker.name });
  const linkedCategory = await call(
    owner,
    `/admin/inventory/products/${withUnlinkedBrand.id}`,
    "PATCH",
    {
      version: withUnlinkedBrand.version,
      classification: { categoryId: newParentId, subcategoryId: childId },
    },
  );
  expect(linkedCategory.status).toBe(200);
  expect(productSchema.parse(await linkedCategory.json())).toMatchObject({
    brand: maker.name,
    classification: { categoryId: newParentId, subcategoryId: childId, brandId: null },
  });
});

test("a reviewed classification reorder persists atomically and fences concurrent edits", async () => {
  const path = "/admin/inventory/classifications";
  async function catalogue() {
    const result = await call(owner, path);
    expect(result.status).toBe(200);
    return inventoryClassificationListSchema.parse(await result.json());
  }
  const ids = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ] as const;
  const [first, middle, last, brand] = ids;
  const { generation } = await catalogue();
  for (const [index, id] of ids.entries()) {
    const result = await call(owner, `${path}/${id}`, "PUT", {
      generation,
      kind: index === 3 ? "brand" : "category",
      parentId: null,
      name: ["Apple", "Berry", "Cherry", "Maker"][index],
      version: 0,
      position: 0,
      active: index !== 1,
    });
    expect(result.status, await result.clone().text()).toBe(200);
  }
  const order = (list: Awaited<ReturnType<typeof catalogue>>) =>
    list.entries
      .filter(({ kind }) => kind === "category")
      .map(({ id, version }) => ({ id, version }));
  const original = await catalogue();
  const categories = order(original);
  expect(categories.map(({ id }) => id)).toEqual([first, middle, last]);
  const update = (who: Actor, input: unknown) => call(who, `${path}/order`, "PUT", input);
  const payload = { kind: "category", parentId: null, entries: categories.toReversed() };
  const reviewed = { ...payload, generation };
  expect((await update(staff, reviewed)).status).toBe(403);
  expect((await update(owner, { ...reviewed, generation: "old-replica" })).status).toBe(409);
  expect((await update(owner, { ...reviewed, entries: categories.slice(1) })).status).toBe(409);
  expect(
    (await update(owner, { ...reviewed, entries: [...categories, categories[0]] })).status,
  ).toBe(400);
  const replaced = [...categories.slice(0, 2), { id: brand, version: 1 }];
  expect((await update(owner, { ...reviewed, entries: replaced })).status).toBe(409);
  expect(await catalogue()).toEqual(original);
  const rest = await update(owner, reviewed);
  expect(rest.status, await rest.clone().text()).toBe(200);
  const changed = await catalogue();
  expect(order(changed).map(({ id }) => id)).toEqual([last, middle, first]);
  expect(changed.entries.find((row) => row.id === brand)).toEqual(
    original.entries.find((row) => row.id === brand),
  );
  expect(changed.entries.find((row) => row.id === middle)?.active).toBe(false);
  expect((await update(owner, reviewed)).status).toBe(409);

  const entries = order(changed).toReversed();
  const reorder = {
    kind: "inventory.classification_reorder",
    mutationId: mid(),
    createdAt: new Date().toISOString(),
    payload: { ...payload, entries, move: { source: first, anchor: last, after: false } },
  };
  const result = (await push(t, owner, [reorder])).body;
  expect(result.results[0]).toMatchObject({ status: "applied" });
  expect(result.headSeq).toBeGreaterThan(0);
  const after = await catalogue();
  expect(order(after).map(({ id }) => id)).toEqual([first, middle, last]);
  expect((await push(t, owner, [reorder])).body.results[0]).toMatchObject({
    status: "applied",
    replayed: true,
  });
  expect(await catalogue()).toEqual(after);
});

test("bulk product actions change every selected product, are audited and need inventory access", async () => {
  const first = await product();
  const second = await product({ name: "Mask", sku: "MASK-200" });
  const bulk = (who: Actor, change: unknown, ids = [first.id, second.id]) =>
    call(who, "/admin/inventory/products/bulk", "POST", { productIds: ids, change });
  expect((await bulk(client, { kind: "active", active: false })).status).toBe(403);
  expect((await bulk(owner, { kind: "tax", taxBasisPoints: 10001 })).status).toBe(400);
  expect((await bulk(owner, { kind: "active", active: false }, [first.id, first.id])).status).toBe(
    400,
  );
  const taxed = await bulk(owner, { kind: "tax", taxBasisPoints: 1000 });
  expect(taxed.status, await taxed.clone().text()).toBe(200);
  const result = (await taxed.json()) as {
    updated: number;
    products: { taxBasisPoints: number }[];
  };
  expect(result.updated).toBe(2);
  expect(result.products.every((item) => item.taxBasisPoints === 1000)).toBe(true);
  expect((await bulk(owner, { kind: "resellable", resellable: false })).status).toBe(200);
  expect((await bulk(owner, { kind: "location", storageLocation: " Almacén B " })).status).toBe(
    200,
  );
  const rows = await t.db.select().from(retailProduct);
  expect(rows.every((row) => !row.resellable && row.storageLocation === "Almacén B")).toBe(true);
  expect(rows.every((row) => row.version === 4)).toBe(true);
  const audits = await t.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.action, "inventory.product_updated"));
  expect(audits.filter((row) => (row.metadata as { bulk?: string }).bulk)).toHaveLength(6);
  const missing = await bulk(owner, { kind: "active", active: false }, [
    first.id,
    crypto.randomUUID(),
  ]);
  expect(missing.status).toBe(404);
  const [unchanged] = await t.db.select().from(retailProduct).where(eq(retailProduct.id, first.id));
  expect(unchanged?.active).toBe(true);
});
