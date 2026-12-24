import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { accountEmailOutbox, retailProduct, staffProfile, user } from "@sob/db";
import { eq } from "drizzle-orm";
import { type Actor, actor, json, seedFixtures, setupApiTest } from "../../../test/helpers";
import { sendLowStockAlerts } from "./low-stock-alerts";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let owner: Actor;
let manager: Actor;
let staff: Actor;
const call = (who: Actor, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who.cookie);
const sweep = () => sendLowStockAlerts({ db: t.db, config: t.config });
const outbox = () => t.db.select().from(accountEmailOutbox);

async function product(extra: Record<string, unknown> = {}) {
  const response = await call(owner, "/admin/inventory/products", "POST", {
    name: "Repair shampoo",
    priceCents: 2000,
    openingStock: 5,
    lowStockThreshold: 2,
    idempotencyKey: crypto.randomUUID(),
    ...extra,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json()) as { id: string; version: number; inventoryGeneration: string };
}

async function consume(item: { id: string; inventoryGeneration: string }, quantity: number) {
  const current = (await (await call(owner, `/admin/inventory/products/${item.id}`)).json()) as {
    version: number;
  };
  const response = await call(owner, `/admin/inventory/products/${item.id}/movements`, "POST", {
    kind: "consume",
    generation: item.inventoryGeneration,
    quantity,
    version: current.version,
    reason: "Used in the salon",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(response.status, await response.clone().text()).toBe(201);
}

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "low_stock" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  await seedFixtures(t.db);
  [owner, manager, staff] = await Promise.all([
    actor(t, "owner", "alerts-owner@example.com"),
    actor(t, "staff", "alerts-manager@example.com"),
    actor(t, "staff", "alerts-pro@example.com"),
  ]);
  await t.db.update(user).set({ emailVerified: true });
  if (manager.staffId)
    await t.db
      .update(staffProfile)
      .set({ accessPreset: "manager" })
      .where(eq(staffProfile.id, manager.staffId));
});

test("a drop to the minimum emails the owner and managers once per low-stock period", async () => {
  const item = await product();
  expect(await sweep()).toBe(0);

  await consume(item, 3);
  expect(await sweep()).toBe(2);
  const jobs = await outbox();
  expect(jobs).toHaveLength(2);
  // Payloads are sealed: the recipients are visible only through the throttle digest count.
  expect(jobs.every((job) => !job.payload.includes("Repair shampoo"))).toBe(true);

  // Selling more while still low does not repeat the alert.
  await consume(item, 1);
  expect(await sweep()).toBe(0);

  // Restocking above the minimum ends the period; a later drop alerts again.
  const current = (await (await call(owner, `/admin/inventory/products/${item.id}`)).json()) as {
    version: number;
  };
  const receive = await call(owner, `/admin/inventory/products/${item.id}/movements`, "POST", {
    kind: "receive",
    generation: item.inventoryGeneration,
    quantity: 10,
    version: current.version,
    reason: "Supplier delivery",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(receive.status).toBe(201);
  const [restocked] = await t.db.select().from(retailProduct).where(eq(retailProduct.id, item.id));
  expect(restocked?.lowStockSince).toBeNull();
  await consume(item, 10);
  expect(await sweep()).toBe(2);
  expect(staff.staffId).toBeTruthy();
});

test("new products and threshold edits never alert; switched off settles silently", async () => {
  const empty = await product({ name: "Empty from the start", openingStock: 0 });
  expect(await sweep()).toBe(0);

  const raised = await product({ name: "Raised minimum", lowStockThreshold: 1 });
  const update = await call(owner, `/admin/inventory/products/${raised.id}`, "PATCH", {
    version: raised.version,
    lowStockThreshold: 9,
  });
  expect(update.status, await update.clone().text()).toBe(200);
  expect(await sweep()).toBe(0);

  expect((await call(manager, "/admin/inventory/alerts", "PUT", { enabled: false })).status).toBe(
    403,
  );
  const off = await call(owner, "/admin/inventory/alerts", "PUT", { enabled: false });
  expect(await off.json()).toEqual({ enabled: false, canManage: true });
  const other = await product({ name: "Quiet", openingStock: 3 });
  await consume(other, 2);
  expect(await sweep()).toBe(0);
  expect(await outbox()).toHaveLength(0);

  // Turning the alerts back on does not send the backlog of the quiet period.
  await call(owner, "/admin/inventory/alerts", "PUT", { enabled: true });
  expect(await sweep()).toBe(0);
  expect(await (await call(staff, "/admin/inventory/alerts")).json()).toEqual({
    enabled: true,
    canManage: false,
  });
});
