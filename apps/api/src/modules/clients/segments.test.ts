import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  clientIdsResponseSchema,
  clientLifetimeSchema,
  clientSegmentCountsSchema,
  listClientsResponseSchema,
} from "@sob/contracts";
import {
  appointment,
  appointmentService,
  benefitPlan,
  clientProfile,
  giftCard,
  passContract,
  passPeriod,
} from "@sob/db";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  NOW,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let ana: Actor;
const ids: Record<string, string> = {};
const DAY = 86400000;
const at = (days: number, hour = 0) => new Date(NOW.getTime() + days * DAY + hour * 3600000);
let slot = 0;

async function visit(
  clientId: string,
  days: number,
  status: "booked" | "completed" | "cancelled" | "no_show" = "completed",
  options: { staffId?: string; serviceId?: string; createdAt?: Date } = {},
) {
  // Each appointment gets its own hour so the overlap constraint never fires.
  const startsAt = at(days, (slot++ % 20) * 0.5);
  const [row] = await t.db
    .insert(appointment)
    .values({
      staffId: options.staffId ?? f.anaId,
      clientId,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 20 * 60000),
      status,
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    })
    .returning();
  if (options.serviceId)
    await t.db.insert(appointmentService).values({
      appointmentId: row!.id,
      serviceId: options.serviceId,
      position: 0,
      name: "Color",
      durationMinutes: 20,
      bufferMinutes: 0,
      priceCents: 1000,
      currency: "EUR",
    });
  return row!;
}

beforeAll(async () => {
  t = await setupApiTest();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  slot = 0;
  f = await seedFixtures(t.db);
  [owner, ana] = await Promise.all([
    actor(t, "owner", "owner@example.com"),
    actor(t, "staff", "ana@example.com", { staffProfileId: f.anaId }),
  ]);
  const names = ["fresh", "loyal", "birthday", "lapsed", "today", "gift", "pass", "blocked"];
  const rows = await t.db
    .insert(clientProfile)
    .values(
      names.map((name) => ({
        name,
        ...(name === "birthday" ? { contactDetails: { birthday: { month: 3, day: 5 } } } : {}),
        ...(name === "blocked" ? { bookingAccess: "blocked" as const } : {}),
      })),
    )
    .returning();
  for (const row of rows) ids[row.name] = row.id;
  // fresh: first ever visit ten days ago. loyal: three visits in the last three months.
  await visit(ids.fresh!, -10);
  for (const days of [-80, -40, -5]) await visit(ids.loyal!, days);
  await visit(ids.loyal!, -200);
  // lapsed: visited 100 days ago and nothing since.
  await visit(ids.lapsed!, -100);
  await visit(ids.lapsed!, -20, "cancelled");
  // today: booked later today (NOW is 09:00 local).
  await visit(ids.today!, 0, "booked");
  await visit(ids.gift!, -400);
  await t.db.insert(giftCard).values({
    buyerClientId: ids.gift!,
    amountCents: 5000,
    balanceCents: 2000,
    status: "active",
    codeHash: "hash-1",
    codeNonce: "nonce",
    codeLast4: "1234",
    idempotencyKey: "gift-1",
    requestHash: "request",
  });
  const [plan] = await t.db
    .insert(benefitPlan)
    .values({
      name: "Five cuts",
      kind: "package",
      priceCents: 10000,
      includedUses: 5,
      serviceIds: [f.haircutId],
      idempotencyKey: "plan",
      requestHash: "plan",
    })
    .returning();
  const [contract] = await t.db
    .insert(passContract)
    .values({
      planId: plan!.id,
      clientId: ids.pass!,
      kind: "package",
      name: "Five cuts",
      priceCents: 10000,
      taxBasisPoints: 0,
      includedUses: 5,
      discountBasisPoints: 0,
      serviceIds: [f.haircutId],
      timezone: "Europe/Madrid",
      status: "active",
      idempotencyKey: "contract",
      requestHash: "contract",
    })
    .returning();
  await t.db.insert(passPeriod).values({
    contractId: contract!.id,
    index: 0,
    status: "active",
    priceCents: 10000,
    startsAt: at(-10),
  });
});

const call = (who: Actor, path: string) => json(t.app, path, "GET", undefined, who.cookie);
async function listed(query: string) {
  const response = await call(owner, `/admin/clients?pageSize=100&${query}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return listClientsResponseSchema
    .parse(await response.json())
    .clients.map((client) => client.name)
    .sort();
}

test("automatic groups are computed by the server with their counts", async () => {
  const response = await call(owner, "/admin/clients/segments");
  expect(response.status).toBe(200);
  const counts = Object.fromEntries(
    clientSegmentCountsSchema
      .parse(await response.json())
      .segments.map(({ segment, count }) => [segment, count]),
  );
  expect(counts).toEqual({
    new: 1,
    loyal: 1,
    birthday: 1,
    lapsed: 2,
    // Lucia (fixture), birthday, pass and blocked never booked.
    never_booked: 4,
    today: 1,
    gift_card: 1,
    pass: 1,
    blocked: 1,
  });
  expect(await listed("segment=new")).toEqual(["fresh"]);
  expect(await listed("segment=loyal")).toEqual(["loyal"]);
  expect(await listed("segment=birthday")).toEqual(["birthday"]);
  expect(await listed("segment=lapsed")).toEqual(["gift", "lapsed"]);
  expect(await listed("segment=lapsed&lapsedDays=365")).toEqual(["gift"]);
  expect(await listed("segment=today")).toEqual(["today"]);
  expect(await listed("segment=gift_card")).toEqual(["gift"]);
  expect(await listed("segment=pass")).toEqual(["pass"]);
  expect(await listed("segment=blocked")).toEqual(["blocked"]);
  expect(await listed("segment=never_booked")).toEqual(["Lucia", "birthday", "blocked", "pass"]);
});

test("merged identities count towards the surviving client", async () => {
  const [old] = await t.db.insert(clientProfile).values({ name: "old copy" }).returning();
  await visit(old!.id, -3);
  await visit(old!.id, -2);
  const pair = { sourceId: old!.id, targetId: ids.fresh! };
  const preview = await json(t.app, "/admin/clients/merge/preview", "POST", pair, owner.cookie);
  const { reviewHash } = (await preview.json()) as { reviewHash: string };
  const merged = await json(
    t.app,
    "/admin/clients/merge",
    "POST",
    { ...pair, reviewHash, confirmedSamePerson: true, idempotencyKey: crypto.randomUUID() },
    owner.cookie,
  );
  expect(merged.status, await merged.clone().text()).toBe(201);
  expect(await listed("segment=loyal")).toEqual(["fresh", "loyal"]);
});

test("search by bookings filters by local dates, service, professional and status", async () => {
  await visit(ids.birthday!, 2, "booked", { staffId: f.beaId, serviceId: f.colorId });
  await visit(ids.blocked!, 3, "no_show", { serviceId: f.colorId });
  expect(await listed(`serviceId=${f.colorId}`)).toEqual(["birthday", "blocked"]);
  expect(await listed(`serviceId=${f.colorId}&staffId=${f.beaId}`)).toEqual(["birthday"]);
  expect(
    await listed(`serviceId=${f.colorId.toUpperCase()}&staffId=${f.beaId.toUpperCase()}`),
  ).toEqual(["birthday"]);
  expect(await listed("appointmentStatus=no_show")).toEqual(["blocked"]);
  // Cancelled bookings only match when asked for explicitly.
  expect(await listed("bookedFrom=2026-02-10&bookedTo=2026-02-10")).toEqual([]);
  expect(
    await listed("bookedFrom=2026-02-10&bookedTo=2026-02-10&appointmentStatus=cancelled"),
  ).toEqual(["lapsed"]);
  expect(await listed("bookedFrom=2026-03-02&bookedTo=2026-03-05&segment=today")).toEqual([
    "today",
  ]);
  const bad = await call(owner, "/admin/clients?bookedFrom=2026-03-05&bookedTo=2026-03-01");
  expect(bad.status).toBe(400);
});

test("the id query returns every match for bulk selection", async () => {
  const response = await call(owner, "/admin/clients/ids?segment=lapsed");
  expect(response.status).toBe(200);
  const body = clientIdsResponseSchema.parse(await response.json());
  expect(body.total).toBe(2);
  expect(new Set(body.ids)).toEqual(new Set([ids.gift!, ids.lapsed!]));
});

test("lifetime figures show money only to people who can see the whole salon's finances", async () => {
  const response = await call(owner, `/admin/clients/${ids.loyal}/lifetime`);
  expect(response.status).toBe(200);
  expect(clientLifetimeSchema.parse(await response.json())).toEqual({ visits: 4, netCents: 0 });
  const limited = await call(ana, `/admin/clients/${ids.loyal}/lifetime`);
  expect(limited.status).toBe(200);
  expect(clientLifetimeSchema.parse(await limited.json()).netCents).toBeNull();
});
