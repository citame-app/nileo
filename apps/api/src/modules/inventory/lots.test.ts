import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { accountEmailOutbox, stockLot, user } from "@sob/db";
import { asc, eq } from "drizzle-orm";
import { type Actor, actor, json, NOW, seedFixtures, setupApiTest } from "../../../test/helpers";
import { sendExpiryAlerts } from "./low-stock-alerts";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let owner: Actor;
let pro: Actor;
const call = (who: Actor, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who.cookie);
type Item = { id: string; version: number; inventoryGeneration: string };

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "stock_lots" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  await seedFixtures(t.db);
  [owner, pro] = await Promise.all([
    actor(t, "owner", "lots-owner@example.com"),
    actor(t, "staff", "lots-pro@example.com"),
  ]);
  await t.db.update(user).set({ emailVerified: true });
});

async function product(openingStock = 0) {
  const response = await call(owner, "/admin/inventory/products", "POST", {
    name: "Tinte castaño",
    priceCents: 900,
    openingStock,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json()) as Item;
}

const current = async (id: string) =>
  (await (await call(owner, `/admin/inventory/products/${id}`)).json()) as Item & {
    stockOnHand: number;
  };

async function move(
  item: Item,
  kind: "receive" | "consume",
  quantity: number,
  lot?: { code: string | null; expiresOn: string | null },
) {
  const { version } = await current(item.id);
  const response = await call(owner, `/admin/inventory/products/${item.id}/movements`, "POST", {
    kind,
    generation: item.inventoryGeneration,
    quantity,
    version,
    reason: "Movimiento de prueba",
    idempotencyKey: crypto.randomUUID(),
    ...(lot ? { lot } : {}),
  });
  expect(response.status, await response.clone().text()).toBe(201);
}

const lots = async (id: string) =>
  (
    await t.db
      .select()
      .from(stockLot)
      .where(eq(stockLot.productId, id))
      .orderBy(asc(stockLot.createdAt))
  ).map((lot) => [lot.code, lot.expiresOn, lot.quantity]);

test("stock leaves from the lot that expires first, whatever removes it", async () => {
  const dye = await product(2);
  await move(dye, "receive", 4, { code: "B-200", expiresOn: "2026-09-30" });
  const { version } = await current(dye.id);
  const receipt = await call(owner, "/admin/inventory/receipts", "POST", {
    receivedOn: "2026-03-01",
    supplierId: null,
    invoiceReference: null,
    notes: null,
    idempotencyKey: crypto.randomUUID(),
    generation: dye.inventoryGeneration,
    actorUserId: owner.userId,
    lines: [
      {
        productId: dye.id,
        quantity: 3,
        version,
        lot: { code: "A-100", expiresOn: "2026-03-20" },
      },
    ],
  });
  expect(receipt.status, await receipt.clone().text()).toBe(201);
  expect(((await receipt.json()) as { lines: unknown[] }).lines).toEqual([
    expect.objectContaining({ lot: { code: "A-100", expiresOn: "2026-03-20" } }),
  ]);
  expect((await current(dye.id)).stockOnHand).toBe(9);

  // 4 units: the 3 of lot A-100, which expires first, and 1 of lot B-200.
  await move(dye, "consume", 4);
  expect(await lots(dye.id)).toEqual([
    ["B-200", "2026-09-30", 3],
    ["A-100", "2026-03-20", 0],
  ]);

  const listed = await call(pro, "/admin/inventory/lots");
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({
    lots: [{ code: "B-200", quantity: 3 }],
    warningDays: 30,
    canManage: false,
  });
});

test("an expired lot is written off on its own and announced once", async () => {
  const dye = await product(5);
  await move(dye, "receive", 2, { code: null, expiresOn: "2026-02-15" });
  await move(dye, "receive", 2, { code: "LATE", expiresOn: "2027-01-01" });

  const expiring = (await (await call(owner, "/admin/inventory/lots?expiring=true")).json()) as {
    lots: { id: string; expiresOn: string }[];
  };
  expect(expiring.lots.map((lot) => lot.expiresOn)).toEqual(["2026-02-15"]);
  const [expired] = expiring.lots;
  if (!expired) throw new Error("missing lot");

  const discard = {
    quantity: 2,
    reason: "Lote caducado",
    idempotencyKey: crypto.randomUUID(),
  };
  expect(
    (await call(pro, `/admin/inventory/lots/${expired.id}/discard`, "POST", discard)).status,
  ).toBe(403);
  const first = await call(owner, `/admin/inventory/lots/${expired.id}/discard`, "POST", discard);
  expect(first.status, await first.clone().text()).toBe(200);
  // Retrying the same request does not remove the units twice.
  const again = await call(owner, `/admin/inventory/lots/${expired.id}/discard`, "POST", discard);
  expect(again.status).toBe(200);
  expect((await current(dye.id)).stockOnHand).toBe(7);
  expect(await lots(dye.id)).toEqual([
    [null, "2026-02-15", 0],
    ["LATE", "2027-01-01", 2],
  ]);
  expect(
    (
      await call(owner, `/admin/inventory/lots/${expired.id}/discard`, "POST", {
        ...discard,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);

  await move(dye, "receive", 1, { code: "SOON", expiresOn: "2026-03-25" });
  expect(await sendExpiryAlerts({ db: t.db, config: t.config, now: () => NOW })).toBe(1);
  expect(await sendExpiryAlerts({ db: t.db, config: t.config, now: () => NOW })).toBe(0);
  // The written-off lot is no longer announced: only the owner's single email is queued.
  expect(await t.db.select().from(accountEmailOutbox)).toHaveLength(1);
});
