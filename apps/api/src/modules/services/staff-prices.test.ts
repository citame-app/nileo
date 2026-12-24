import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  adminServiceSchema,
  appointmentSchema,
  listServicesResponseSchema,
  peakPriceQuoteSchema,
} from "@sob/contracts";
import { appointmentService, service } from "@sob/db";
import { eq } from "drizzle-orm";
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
const at = (hour: number) => `2026-03-09T${hour}:00:00.000Z`;
const call = (path: string, method = "GET", data?: unknown) =>
  json(t.app, path, method, data, owner.cookie);

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "staff_prices" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  await t.db.update(service).set({ currency: "EUR" }).where(eq(service.id, f.haircutId));
  owner = await actor(t, "owner", "price-owner@example.com");
});

async function assign(staffPrices?: { staffId: string; priceCents: number }[]) {
  const response = await call(`/admin/services/${f.haircutId}/staff`, "PUT", {
    staffIds: [f.anaId],
    ...(staffPrices ? { staffPrices } : {}),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return adminServiceSchema.parse(await response.json());
}
async function catalogue() {
  const response = await t.app.request("/services");
  const { services } = listServicesResponseSchema.parse(await response.json());
  return services.find((row) => row.id === f.haircutId);
}
async function quoted(hour: number, staffId?: string) {
  const query = new URLSearchParams({ startsAt: at(hour), serviceIds: f.haircutId });
  if (staffId) query.set("staffId", staffId);
  const response = await t.app.request(`/availability/peak-price?${query}`);
  return peakPriceQuoteSchema.parse(await response.json()).services[0]?.priceCents;
}
async function book(hour: number, extra: object = {}) {
  const response = await call("/appointments", "POST", {
    staffId: f.anaId,
    clientId: f.clientId,
    serviceIds: [f.haircutId],
    startsAt: at(hour),
    ...extra,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return appointmentSchema.parse(await response.json());
}

test("a professional's own price applies only when they are the one chosen", async () => {
  const before = await catalogue();
  expect(before?.staffPrices).toBeUndefined();

  const saved = await assign([{ staffId: f.anaId, priceCents: 13000 }]);
  expect(saved.staffPrices).toEqual([{ staffId: f.anaId, priceCents: 13000 }]);
  const after = await catalogue();
  expect(after).toMatchObject({ priceCents: 10000, staffPrices: saved.staffPrices });
  // A changed price invalidates what was reviewed before.
  expect(after?.quoteHash).not.toBe(before?.quoteHash);

  expect(await quoted(12)).toBe(10000);
  expect(await quoted(12, f.anaId)).toBe(13000);

  const chosen = await book(12, { professionalPreference: "specific" });
  expect(chosen.services[0]?.priceCents).toBe(13000);
  const anyone = await book(14, { professionalPreference: "any" });
  expect(anyone.services[0]?.priceCents).toBe(10000);
  // The salon booking into somebody's calendar says nothing: their price applies.
  expect((await book(16)).services[0]?.priceCents).toBe(13000);
});

test("reassigning keeps prices, an empty list removes them and strangers have none", async () => {
  await assign([{ staffId: f.anaId, priceCents: 13000 }]);
  expect((await assign()).staffPrices).toHaveLength(1);
  const booked = await book(12);
  expect((await assign([])).staffPrices).toBeUndefined();
  expect((await book(14)).services[0]?.priceCents).toBe(10000);
  // What was already booked keeps its price.
  const [line] = await t.db
    .select()
    .from(appointmentService)
    .where(eq(appointmentService.appointmentId, booked.id));
  expect(line?.priceCents).toBe(13000);

  const stranger = await call(`/admin/services/${f.haircutId}/staff`, "PUT", {
    staffIds: [f.anaId],
    staffPrices: [{ staffId: crypto.randomUUID(), priceCents: 1 }],
  });
  expect(stranger.status).toBe(400);
});
