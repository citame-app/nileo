import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { appointment, appointmentService, retailProduct, stockMovement } from "@sob/db";
import { asc, eq } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let pro: Actor;
const call = (who: Actor, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who.cookie);

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "service_usage" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  [owner, pro] = await Promise.all([
    actor(t, "owner", "usage-owner@example.com"),
    actor(t, "staff", "usage-pro@example.com", { staffProfileId: f.anaId }),
  ]);
});

async function product(name: string, openingStock: number) {
  const response = await call(owner, "/admin/inventory/products", "POST", {
    name,
    priceCents: 0,
    resellable: false,
    openingStock,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

let day = 0;
async function pastVisit(serviceIds: string[]) {
  const startsAt = new Date(Date.UTC(2026, 1, 20 + day++, 12));
  const [visit] = await t.db
    .insert(appointment)
    .values({
      staffId: f.anaId,
      clientId: f.clientId,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
    })
    .returning();
  if (!visit) throw new Error("insert failed");
  await t.db.insert(appointmentService).values(
    serviceIds.map((serviceId, position) => ({
      appointmentId: visit.id,
      serviceId,
      position,
      name: "Service",
      durationMinutes: 45,
      bufferMinutes: 0,
      priceCents: 1000,
      currency: "ARS",
    })),
  );
  return visit.id;
}

async function setStatus(id: string, status: "completed" | "no_show") {
  const [current] = await t.db.select().from(appointment).where(eq(appointment.id, id));
  const response = await call(owner, `/appointments/${id}`, "PATCH", {
    version: current?.version,
    status,
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

const stock = async (id: string) =>
  (await t.db.select().from(retailProduct).where(eq(retailProduct.id, id)))[0]?.stockOnHand;

test("completing a visit takes each service's products from stock, adding up fractions", async () => {
  const dye = await product("Tinte castaño", 10);
  const shampoo = await product("Champú técnico", 3);
  const saved = await call(owner, `/admin/inventory/usage/${f.colorId}`, "PUT", {
    products: [
      { productId: dye, quantity: "1" },
      { productId: shampoo, quantity: "0,4" },
    ],
  });
  expect(saved.status, await saved.clone().text()).toBe(200);
  expect(((await saved.json()) as { products: { quantity: string }[] }).products).toEqual([
    expect.objectContaining({ productId: dye, quantity: "1" }),
    expect.objectContaining({ productId: shampoo, quantity: "0.4" }),
  ]);
  // Professionals can read the usage but not change it.
  expect((await call(pro, "/admin/inventory/usage")).status).toBe(200);
  expect(
    (await call(pro, `/admin/inventory/usage/${f.colorId}`, "PUT", { products: [] })).status,
  ).toBe(403);

  // Two colours in one visit: 2 tubes and 0.8 bottles, which stays as a fraction.
  const first = await pastVisit([f.colorId, f.colorId, f.haircutId]);
  await setStatus(first, "completed");
  expect(await stock(dye)).toBe(8);
  expect(await stock(shampoo)).toBe(3);

  // The next colour adds 0.4 more and finishes a bottle.
  const second = await pastVisit([f.colorId]);
  await setStatus(second, "completed");
  expect(await stock(dye)).toBe(7);
  expect(await stock(shampoo)).toBe(2);

  // Correcting the second visit to a no-show gives back the tube and the bottle it finished.
  await setStatus(second, "no_show");
  expect(await stock(dye)).toBe(8);
  expect(await stock(shampoo)).toBe(3);
  // Marking it completed again takes them once more.
  await setStatus(second, "completed");
  expect(await stock(dye)).toBe(7);
  expect(await stock(shampoo)).toBe(2);

  const movements = await t.db
    .select()
    .from(stockMovement)
    .where(eq(stockMovement.productId, shampoo))
    .orderBy(asc(stockMovement.createdAt));
  expect(movements.map((row) => [row.kind, row.quantityDelta])).toEqual([
    ["opening", 3],
    ["consume", -1],
    ["consume", 1],
    ["consume", -1],
  ]);
});

test("a visit never takes stock held by open sales and still completes", async () => {
  const dye = await product("Tinte rubio", 1);
  await t.db.update(retailProduct).set({ stockReserved: 1 }).where(eq(retailProduct.id, dye));
  await call(owner, `/admin/inventory/usage/${f.colorId}`, "PUT", {
    products: [{ productId: dye, quantity: "2" }],
  });
  const visit = await pastVisit([f.colorId]);
  await setStatus(visit, "completed");
  expect(await stock(dye)).toBe(1);
  await setStatus(visit, "no_show");
  expect(await stock(dye)).toBe(1);
});

test("an unknown or archived product cannot be added to a service", async () => {
  const response = await call(owner, `/admin/inventory/usage/${f.colorId}`, "PUT", {
    products: [{ productId: crypto.randomUUID(), quantity: "1" }],
  });
  expect(response.status).toBe(404);
  const invalid = await call(owner, `/admin/inventory/usage/${f.colorId}`, "PUT", {
    products: [{ productId: crypto.randomUUID(), quantity: "0" }],
  });
  expect(invalid.status).toBe(400);
});

test.each([true, false])(
  "fractional corrections only return stock actually taken (oldest first: %s)",
  async (oldestFirst) => {
    const empty = await product("Empty", 0);
    const held = await product("Held", 1);
    const partial = await product("Partial", 1);
    const full = await product("Full", 3);
    await t.db.update(retailProduct).set({ stockReserved: 1 }).where(eq(retailProduct.id, held));
    for (const [serviceId, quantity] of [
      [f.colorId, "0.5"],
      [f.haircutId, "1.5"],
    ] as const) {
      const saved = await call(owner, `/admin/inventory/usage/${serviceId}`, "PUT", {
        products: [empty, held, partial, full].map((productId) => ({ productId, quantity })),
      });
      expect(saved.status).toBe(200);
    }
    const first = await pastVisit([f.colorId]);
    const second = await pastVisit([f.haircutId]);
    const balances = () => Promise.all([empty, held, partial, full].map(stock));
    await setStatus(first, "completed");
    await setStatus(second, "completed");
    expect(await balances()).toEqual([0, 1, 0, 1]);
    await setStatus((oldestFirst ? first : second).toUpperCase(), "no_show");
    expect(await balances()).toEqual(oldestFirst ? [0, 1, 0, 2] : [0, 1, 1, 3]);
    await setStatus(oldestFirst ? second : first, "no_show");
    expect(await balances()).toEqual([0, 1, 1, 3]);
  },
);
