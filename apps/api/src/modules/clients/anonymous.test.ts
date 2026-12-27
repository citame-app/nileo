import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  adminClientSchema,
  appointmentSchema,
  clientSegmentCountsSchema,
  listClientsResponseSchema,
  reportClientRankingSchema,
  reportClientsSchema,
} from "@sob/contracts";
import { appointment, clientProfile } from "@sob/db";
import { eq } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  MONDAY_0900,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";

// "Leave it blank": reception books a visit for someone nobody wrote down. Each visit gets its own
// hidden profile, so the calendar and the till work as usual and the directory stays clean.

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "anonymous" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  owner = await actor(t, "owner", "owner@example.com");
});

const later = (minutes: number) =>
  new Date(Date.parse(MONDAY_0900) + minutes * 60_000).toISOString();
const post = (client: object, startsAt = MONDAY_0900) =>
  json(
    t.app,
    "/appointments",
    "POST",
    { staffId: f.anaId, serviceIds: [f.haircutId], startsAt, client },
    owner.cookie,
  );
async function book(startsAt = MONDAY_0900) {
  const res = await post({ name: "No client", anonymous: true }, startsAt);
  expect(res.status).toBe(201);
  return appointmentSchema.parse(await res.json());
}
const get = async (path: string) => {
  const res = await t.app.request(path, { headers: { cookie: owner.cookie } });
  expect(res.status).toBe(200);
  return res.json();
};
const names = async (path = "/admin/clients") =>
  listClientsResponseSchema.parse(await get(path)).clients.map((client) => client.name);

test("each visit without a client gets its own profile, hidden from the directory", async () => {
  const before = await names();
  const segments = clientSegmentCountsSchema.parse(await get("/admin/clients/segments"));
  const [first, second] = [await book(), await book(later(120))];
  expect(first.clientId).not.toBe(second.clientId);
  expect(await names()).toEqual(before);
  expect(await names("/admin/clients?search=No%20client")).toEqual([]);
  expect(clientSegmentCountsSchema.parse(await get("/admin/clients/segments"))).toEqual(segments);
});

test("an anonymous booking cannot carry contact data", async () => {
  expect((await post({ name: "No client", anonymous: true, phone: "+34600000000" })).status).toBe(
    400,
  );
  expect((await post({ name: "No client", anonymous: true, email: "a@b.co" })).status).toBe(400);
});

test("writing down who came turns the visit into a normal client", async () => {
  const { clientId } = await book();
  const res = await json(
    t.app,
    `/admin/clients/${clientId}`,
    "PATCH",
    { name: "Nora Gil", phone: "+34600000001" },
    owner.cookie,
  );
  expect(res.status).toBe(200);
  expect(adminClientSchema.parse(await res.json()).contactDetails?.anonymous).toBeUndefined();
  expect(await names("/admin/clients?search=Nora")).toEqual(["Nora Gil"]);
});

test("private notes alone keep the visit anonymous", async () => {
  const { clientId } = await book();
  const res = await json(
    t.app,
    `/admin/clients/${clientId}`,
    "PATCH",
    { notes: "Paid in cash" },
    owner.cookie,
  );
  expect(res.status).toBe(200);
  expect(await names("/admin/clients?search=No%20client")).toEqual([]);
});

test("client reports leave anonymous visits out", async () => {
  const visit = await book();
  await t.db.update(appointment).set({ status: "completed" }).where(eq(appointment.id, visit.id));
  const day = MONDAY_0900.slice(0, 10);
  const range = `from=${day}&to=${day}`;
  const report = async () =>
    reportClientsSchema.parse(await get(`/admin/reports/clients?${range}`)).totals.newClients;
  const ranking = async () =>
    reportClientRankingSchema.parse(await get(`/admin/reports/client-ranking?${range}`)).total;
  expect(await report()).toBe(0);
  expect(await ranking()).toBe(0);
  // Once identified, the same visit counts.
  await t.db
    .update(clientProfile)
    .set({ contactDetails: {} })
    .where(eq(clientProfile.id, visit.clientId));
  expect(await report()).toBe(1);
  expect(await ranking()).toBe(1);
});
