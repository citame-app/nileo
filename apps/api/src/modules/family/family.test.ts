import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  appointmentSchema,
  calendarResponseSchema,
  errorResponseSchema,
  FAMILY_MEMBERS_MAX,
  familyMembersSchema,
} from "@sob/contracts";
import { appointment, auditLog } from "@sob/db";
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

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let staff: Actor;
let lucia: Actor;
let other: Actor;

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "family" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  [owner, staff, lucia, other] = await Promise.all([
    actor(t, "owner", "family-owner@example.com"),
    actor(t, "staff", "family-ana@example.com", { staffProfileId: f.anaId }),
    actor(t, "client", "lucia@example.com"),
    actor(t, "client", "other@example.com"),
  ]);
});

const call = (who: Actor, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who.cookie);
async function code(res: Response) {
  return errorResponseSchema.parse(await res.json()).error.code;
}
async function add(who: Actor, name: string, relationship = "child") {
  const res = await call(who, "/me/family", "POST", { name, relationship });
  expect(res.status, await res.clone().text()).toBe(201);
  return familyMembersSchema.parse(await res.json()).members;
}
const book = (who: Actor, extra: Record<string, unknown> = {}) =>
  call(who, "/appointments", "POST", {
    staffId: f.anaId,
    serviceIds: [f.haircutId],
    startsAt: MONDAY_0900,
    ...extra,
  });

test("clients keep a private list of people they book for", async () => {
  const [marta] = await add(lucia, "  Marta  ");
  expect(marta).toMatchObject({ name: "Marta", relationship: "child" });
  await add(lucia, "Jorge", "partner");
  const own = familyMembersSchema.parse(await (await call(lucia, "/me/family")).json());
  expect(own.members.map((m) => m.name)).toEqual(["Marta", "Jorge"]);
  // Other clients see nothing and cannot touch Lucía's people.
  expect(familyMembersSchema.parse(await (await call(other, "/me/family")).json()).members).toEqual(
    [],
  );
  const id = marta?.id ?? "";
  expect(
    await code(await call(other, `/me/family/${id}`, "PUT", { name: "X", relationship: "child" })),
  ).toBe("not_found");
  expect(await code(await call(other, `/me/family/${id}`, "DELETE"))).toBe("not_found");
  const renamed = await call(lucia, `/me/family/${id}`, "PUT", {
    name: "Marta López",
    relationship: "child",
  });
  expect(familyMembersSchema.parse(await renamed.json()).members[0]?.name).toBe("Marta López");
  // Staff accounts have no list of their own.
  expect(await code(await call(staff, "/me/family"))).toBe("forbidden");
  expect(
    (await call(lucia, "/me/family", "POST", { name: " ", relationship: "child" })).status,
  ).toBe(400);
});

test("a client cannot save more than the household limit", async () => {
  for (let i = 0; i < FAMILY_MEMBERS_MAX; i++) await add(lucia, `Persona ${i}`, "friend");
  const res = await call(lucia, "/me/family", "POST", { name: "Una más", relationship: "friend" });
  expect(await code(res)).toBe("validation_error");
});

test("a booking for a family member keeps the booker as client and names the attendee", async () => {
  const [marta] = await add(lucia, "Marta");
  const res = await book(lucia, { attendeeId: marta?.id });
  expect(res.status, await res.clone().text()).toBe(201);
  const booked = appointmentSchema.parse(await res.json());
  expect(booked.clientId).toBe(lucia.clientId ?? "");
  expect(booked.attendee).toEqual({ id: marta?.id ?? "", name: "Marta" });

  // The salon calendar shows who comes and who booked.
  const calendar = calendarResponseSchema.parse(
    await (
      await call(owner, "/appointments/calendar?from=2026-03-09T03:00:00Z&to=2026-03-16T03:00:00Z")
    ).json(),
  );
  expect(calendar.appointments[0]).toMatchObject({
    attendee: { name: "Marta" },
    clientId: lucia.clientId ?? "",
  });

  // Archiving the person hides them from new bookings but past appointments keep the name.
  await call(lucia, `/me/family/${marta?.id}`, "DELETE");
  expect(familyMembersSchema.parse(await (await call(lucia, "/me/family")).json()).members).toEqual(
    [],
  );
  const [row] = await t.db.select().from(appointment).where(eq(appointment.id, booked.id));
  expect(row?.attendeeName).toBe("Marta");
  const again = await book(lucia, {
    attendeeId: marta?.id,
    startsAt: new Date(Date.parse(MONDAY_0900) + 3600000).toISOString(),
  });
  expect(await code(again)).toBe("not_found");
});

test("nobody can book for someone else's family member", async () => {
  const [marta] = await add(lucia, "Marta");
  expect(await code(await book(other, { attendeeId: marta?.id }))).toBe("not_found");
  // Staff booking for another client cannot borrow Lucía's people either.
  expect(await code(await book(owner, { clientId: f.clientId, attendeeId: marta?.id }))).toBe(
    "not_found",
  );
  expect(await t.db.select().from(appointment)).toEqual([]);
});

test("the salon manages a client's people and books for them, with an audit trail", async () => {
  const path = `/admin/client-family/${f.clientId}`;
  const created = await call(owner, path, "POST", { name: "Abuela Rosa", relationship: "parent" });
  expect(created.status).toBe(201);
  const [rosa] = familyMembersSchema.parse(await created.json()).members;
  const res = await book(owner, { clientId: f.clientId, attendeeId: rosa?.id });
  expect(res.status, await res.clone().text()).toBe(201);
  expect(appointmentSchema.parse(await res.json()).attendee?.name).toBe("Abuela Rosa");
  // The team reads and edits the list; clients never reach the salon's view of it.
  expect((await call(staff, path)).status).toBe(200);
  expect((await call(lucia, path)).status).toBe(403);
  expect((await call(lucia, path, "POST", { name: "Nadie", relationship: "other" })).status).toBe(
    403,
  );
  const audits = await t.db
    .select({ action: auditLog.action })
    .from(auditLog)
    .where(eq(auditLog.entity, "client_family_member"));
  expect(audits.map((a) => a.action)).toEqual(["client_family.create"]);
});
