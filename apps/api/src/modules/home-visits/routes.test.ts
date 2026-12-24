import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Appointment, AvailabilityResponse, HomeVisitZones } from "@sob/contracts";
import { homeVisitZone, service, staffReservation } from "@sob/db";
import { asc, eq, inArray, sql } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  MONDAY,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
const call = (path: string, body?: unknown, method?: string, who: Actor = owner) =>
  json(t.app, path, method ?? (body ? "POST" : "GET"), body, who.cookie);
/** Monday in the fixture salon (UTC-3): 09:00 local is 12:00Z, 18:00 local is 21:00Z. */
const at = (hhmm: string) => {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(2026, 2, 9, h + 3, m)).toISOString();
};
const HOME = { address: "Calle Mayor 1, 3º B", postcode: "28013" };

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "home_visits" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  owner = await actor(t, "owner", "home-owner@example.com");
});

async function zones() {
  const centro = await call("/admin/home-visits/zones", {
    name: "Centro",
    postcodes: ["28013", "2801"],
    feeCents: 1500,
    travelMinutes: 30,
    active: true,
  });
  expect(centro.status).toBe(201);
  const madrid = await call("/admin/home-visits/zones", {
    name: "Madrid",
    postcodes: ["28"],
    feeCents: 2500,
    travelMinutes: 45,
    active: true,
  });
  return (await madrid.json()) as HomeVisitZones;
}
async function enableHome() {
  await t.db.update(service).set({ homeVisit: true }).where(eq(service.id, f.haircutId));
}
async function book(startsAt: string, extra: Record<string, unknown> = {}) {
  return call("/appointments", {
    staffId: f.anaId,
    serviceIds: [f.haircutId],
    startsAt,
    clientId: f.clientId,
    ...extra,
  });
}
async function reservations(appointmentId: string) {
  return t.db
    .select({ startsAt: staffReservation.startsAt, endsAt: staffReservation.endsAt })
    .from(staffReservation)
    .where(eq(staffReservation.appointmentId, appointmentId))
    .orderBy(asc(staffReservation.position));
}

test("owners manage zones; the most specific postcode prefix wins", async () => {
  const list = await zones();
  expect(list.zones.map((z) => z.name)).toEqual(["Centro", "Madrid"]);
  expect(list.canManage).toBe(true);
  const staff = await actor(t, "staff", "home-staff@example.com");
  expect((await call("/admin/home-visits/zones", undefined, "GET", staff)).status).toBe(200);
  const denied = await call(
    "/admin/home-visits/zones",
    { name: "X", postcodes: ["08"], feeCents: 0, travelMinutes: 10, active: true },
    "POST",
    staff,
  );
  expect(denied.status).toBe(403);
  const invalid = await call("/admin/home-visits/zones", {
    name: "X",
    postcodes: ["2"],
    feeCents: 0,
    travelMinutes: 10,
    active: true,
  });
  expect(invalid.status).toBe(400);

  expect(await (await t.app.request("/home-visits")).json()).toEqual({ available: true });
  const centro = await (await t.app.request("/home-visits/quote?postcode=28013")).json();
  expect(centro).toEqual({
    postcode: "28013",
    zoneName: "Centro",
    feeCents: 1500,
    travelMinutes: 30,
  });
  const madrid = await (await t.app.request("/home-visits/quote?postcode=28100")).json();
  expect(madrid).toMatchObject({ zoneName: "Madrid", feeCents: 2500 });
  expect((await t.app.request("/home-visits/quote?postcode=08001")).status).toBe(400);

  const id = list.zones[1]?.id as string;
  await call(
    `/admin/home-visits/zones/${id}`,
    { name: "Madrid", postcodes: ["28"], feeCents: 2500, travelMinutes: 45, active: false },
    "PUT",
  );
  expect((await t.app.request("/home-visits/quote?postcode=28100")).status).toBe(400);
  const removed = (await (
    await call(`/admin/home-visits/zones/${id}`, undefined, "DELETE")
  ).json()) as HomeVisitZones;
  expect(removed.zones).toHaveLength(1);
});

test("home-visit slots leave room for the trip at both ends of the working day", async () => {
  await zones();
  const path = `/availability?date=${MONDAY}&serviceIds=${f.haircutId}&staffId=${f.anaId}`;
  expect((await t.app.request(`${path}&postcode=28013`)).status).toBe(400);
  await enableHome();
  const salon = (await (await t.app.request(path)).json()) as AvailabilityResponse;
  const home = (await (
    await t.app.request(`${path}&postcode=28013`)
  ).json()) as AvailabilityResponse;
  expect(salon.slots[0]?.startsAt).toBe(at("09:00"));
  expect(home.slots[0]?.startsAt).toBe(at("09:30"));
  // Haircut takes an hour; the professional must be back by 18:00.
  expect(home.slots.at(-1)?.startsAt).toBe(at("16:30"));
  expect(salon.slots.at(-1)?.startsAt).toBe(at("17:00"));
});

test("a home visit blocks the trip in the agenda and adds the travel fee to the receipt", async () => {
  await zones();
  expect((await book(at("09:30"), { homeVisit: HOME })).status).toBe(400);
  await enableHome();
  // Leaving at 08:30 is before Ana starts work.
  expect((await book(at("09:00"), { homeVisit: HOME })).status).toBe(409);
  const created = await book(at("09:30"), { homeVisit: HOME });
  expect(created.status).toBe(201);
  const visit = (await created.json()) as Appointment;
  expect(visit.startsAt).toBe(at("09:30"));
  expect(visit.homeVisit).toEqual({
    address: "Calle Mayor 1, 3º B",
    postcode: "28013",
    zoneName: "Centro",
    feeCents: 1500,
    travelMinutes: 30,
  });
  expect(await reservations(visit.id)).toEqual([
    { startsAt: new Date(at("09:00")), endsAt: new Date(at("11:00")) },
  ]);
  // Ana is driving back until 11:00.
  expect((await book(at("10:30"))).status).toBe(409);
  expect((await book(at("11:00"))).status).toBe(201);

  await t.db
    .update(service)
    .set({ currency: "EUR" })
    .where(inArray(service.id, [f.haircutId, f.colorId]));
  await t.db.execute(
    `update appointment_service set currency = 'EUR' where appointment_id = '${visit.id}'`,
  );
  const sale = await call("/admin/commerce/checkouts", {
    appointmentId: visit.id,
    lines: [],
    idempotencyKey: crypto.randomUUID(),
  });
  expect(sale.status).toBe(201);
  const receipt = (await sale.json()) as {
    lines: { description: string; unitAmountCents: number }[];
    totalCents: number;
  };
  expect(receipt.lines.map((l) => [l.description, l.unitAmountCents])).toEqual([
    ["Haircut", 10000],
    ["Desplazamiento a domicilio (Centro)", 1500],
  ]);
  expect(receipt.totalCents).toBe(11500);
});

test("rescheduling a home visit keeps its trip", async () => {
  await zones();
  await enableHome();
  const visit = (await (await book(at("12:00"), { homeVisit: HOME })).json()) as Appointment;
  const early = await call(
    `/appointments/${visit.id}`,
    { startsAt: at("09:00"), version: visit.version },
    "PATCH",
  );
  expect(early.status).toBe(409);
  const moved = await call(
    `/appointments/${visit.id}`,
    { startsAt: at("14:00"), version: visit.version },
    "PATCH",
  );
  expect(moved.status).toBe(200);
  expect(await reservations(visit.id)).toEqual([
    { startsAt: new Date(at("13:30")), endsAt: new Date(at("15:30")) },
  ]);
  const options = (await (
    await call(
      `/appointments/${visit.id}/availability?date=${MONDAY}&serviceIds=${f.haircutId}&staffId=${f.anaId}`,
    )
  ).json()) as AvailabilityResponse;
  expect(options.slots[0]?.startsAt).toBe(at("09:30"));
});

test("online home visits require current travel terms before booking", async () => {
  const list = await zones();
  await enableHome();
  const client = await actor(t, "client", "home@test.local");
  const quote = async () =>
    (await t.app.request("/home-visits/quote?postcode=28013")).json() as Promise<
      Record<string, unknown>
    >;
  const reviewed = await quote();
  const submit = (terms: Record<string, unknown>) =>
    call(
      "/appointments",
      {
        staffId: f.anaId,
        serviceIds: [f.haircutId],
        startsAt: at("10:00"),
        homeVisit: { ...HOME, ...terms },
      },
      "POST",
      client,
    );
  expect(
    (
      await call(
        `/admin/home-visits/zones/${list.zones[0]?.id}`,
        {
          name: "Centro",
          postcodes: ["28013", "2801"],
          feeCents: 2500,
          travelMinutes: 30,
          active: true,
        },
        "PUT",
      )
    ).status,
  ).toBe(200);
  expect((await submit(reviewed)).status).toBe(409);
  expect((await submit({})).status).toBe(409);
  const current = await quote();
  expect((await submit({ ...current, travelMinutes: 15 })).status).toBe(409);
  expect((await submit({ ...current, zoneName: "Madrid" })).status).toBe(409);
  const result = await submit(current);
  expect(result.status).toBe(201);
  expect(await result.json()).toMatchObject({ homeVisit: { feeCents: 2500, travelMinutes: 30 } });
});

test("concurrent zone additions share the final place", async () => {
  const zone = (n: number) => ({
    name: `Zone ${n}`,
    postcodes: [String(28000 + n)],
    feeCents: 1000,
    travelMinutes: 15,
    active: true,
  });
  await t.db
    .insert(homeVisitZone)
    .values(Array.from({ length: 49 }, (_, i) => ({ ...zone(i), sortOrder: i })));
  let both!: Promise<Response[]>;
  await t.db.transaction(async (tx) => {
    await tx.execute(sql`lock table ${homeVisitZone} in share mode`);
    both = Promise.all([49, 50].map((i) => call("/admin/home-visits/zones", zone(i))));
    for (let i = 0; i < 200; i++) {
      const waiting = await t.db.execute(
        sql`select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'`,
      );
      if (waiting.length >= 2) return;
      await Bun.sleep(10);
    }
    throw Error("Both additions must reach the lock");
  });
  expect((await both).map((r) => r.status).sort()).toEqual([201, 409]);
  expect(await t.db.select().from(homeVisitZone)).toHaveLength(50);
});
