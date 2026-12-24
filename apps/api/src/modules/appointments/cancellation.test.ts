import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { appointmentSchema, calendarAppointmentSchema, errorResponseSchema } from "@sob/contracts";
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
import { mutation, push, uuid } from "../../../test/sync";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let ana: Actor;
let client: Actor;

beforeAll(async () => {
  t = await setupApiTest();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  [owner, ana, client] = await Promise.all([
    actor(t, "owner", "owner@example.com"),
    actor(t, "staff", "ana@example.com", { staffProfileId: f.anaId }),
    actor(t, "client", "c@example.com"),
  ]);
});

const errorCode = async (res: Response) => errorResponseSchema.parse(await res.json()).error.code;
const patch = (who: Actor, id: string, body: Record<string, unknown>) =>
  json(t.app, `/appointments/${id}`, "PATCH", body, who.cookie);

async function book(who: Actor = owner, over: Record<string, unknown> = {}) {
  const res = await json(
    t.app,
    "/appointments",
    "POST",
    {
      staffId: f.anaId,
      serviceIds: [f.haircutId],
      startsAt: MONDAY_0900,
      ...(who.clientId ? {} : { clientId: f.clientId }),
      ...over,
    },
    who.cookie,
  );
  return res;
}
async function booked(who: Actor = owner, over: Record<string, unknown> = {}) {
  const res = await book(who, over);
  expect(res.status).toBe(201);
  return appointmentSchema.parse(await res.json());
}
const stored = async (id: string) => {
  const [row] = await t.db.select().from(appointment).where(eq(appointment.id, id));
  if (!row) throw new Error("missing appointment");
  return row;
};

describe("cancellation reason and note", () => {
  test("the salon cancels with a reason and a note for the client; both are stored and shown", async () => {
    const appt = await booked();
    const res = await patch(ana, appt.id, {
      version: appt.version,
      status: "cancelled",
      cancellationReason: "staff_unavailable",
      cancellationNote: "  Ana is ill, we will call you  ",
    });
    expect(res.status).toBe(200);
    expect(appointmentSchema.parse(await res.json()).cancellation).toEqual({
      reason: "staff_unavailable",
      note: "Ana is ill, we will call you",
    });
    expect(await stored(appt.id)).toMatchObject({
      status: "cancelled",
      cancellationReason: "staff_unavailable",
      cancellationNote: "Ana is ill, we will call you",
    });

    const entry = await json(
      t.app,
      `/appointments/${appt.id}/calendar-entry`,
      "GET",
      undefined,
      owner.cookie,
    );
    expect(calendarAppointmentSchema.parse(await entry.json()).cancellation).toEqual({
      reason: "staff_unavailable",
      note: "Ana is ill, we will call you",
    });
    const [audit] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "appointment.cancel"));
    expect(audit?.metadata).toMatchObject({ cancellationReason: "staff_unavailable" });
    // The note is a message to the client, not something to copy into the audit trail.
    expect(JSON.stringify(audit?.metadata)).not.toContain("Ana is ill");
  });

  test("a reason without a note is fine and a cancel without either has no cancellation", async () => {
    const first = await booked();
    const reasoned = await patch(owner, first.id, {
      version: first.version,
      status: "cancelled",
      cancellationReason: "duplicate",
    });
    expect(appointmentSchema.parse(await reasoned.json()).cancellation).toEqual({
      reason: "duplicate",
      note: null,
    });
    const second = await booked(owner, { startsAt: "2026-03-09T14:00:00.000Z" });
    const plain = await patch(owner, second.id, { version: second.version, status: "cancelled" });
    expect(appointmentSchema.parse(await plain.json()).cancellation).toBeUndefined();
  });

  test("a reason only goes with a cancellation", async () => {
    const appt = await booked();
    const res = await patch(owner, appt.id, {
      version: appt.version,
      notes: "x",
      cancellationReason: "other",
    });
    expect(res.status).toBe(400);
  });

  test("a client cancels their own booking but cannot give a salon reason or note", async () => {
    const appt = await booked(client);
    const denied = await patch(client, appt.id, {
      version: appt.version,
      status: "cancelled",
      cancellationNote: "hello",
    });
    expect(denied.status).toBe(403);
    expect(await errorCode(denied)).toBe("forbidden");
    const ok = await patch(client, appt.id, { version: appt.version, status: "cancelled" });
    expect(ok.status).toBe(200);
  });

  test("the desktop cancel mutation carries the reason and note", async () => {
    const appt = await booked();
    const { body } = await push(t, owner, [
      mutation("appointment.cancel", {
        id: appt.id,
        version: appt.version,
        reason: "salon_issue",
        note: "Power cut",
      }),
    ]);
    expect(body.results[0]?.status).toBe("applied");
    expect(await stored(appt.id)).toMatchObject({
      status: "cancelled",
      cancellationReason: "salon_issue",
      cancellationNote: "Power cut",
    });
  });
});

describe("message to the client when booking", () => {
  test("staff add a message that is stored and returned", async () => {
    const appt = await booked(owner, { clientMessage: " Come 10 minutes early " });
    expect(appt.clientMessage).toBe("Come 10 minutes early");
    expect((await stored(appt.id)).clientMessage).toBe("Come 10 minutes early");
  });

  test("clients cannot write a salon message on their own booking", async () => {
    const res = await book(client, { clientMessage: "hi" });
    expect(res.status).toBe(403);
  });

  test("the desktop create mutation carries the message", async () => {
    const id = uuid();
    const { body } = await push(t, owner, [
      mutation("appointment.create", {
        id,
        staffId: f.anaId,
        serviceIds: [f.haircutId],
        startsAt: MONDAY_0900,
        clientId: f.clientId,
        clientMessage: "Bring the voucher",
      }),
    ]);
    expect(body.results[0]?.status).toBe("applied");
    expect((await stored(id)).clientMessage).toBe("Bring the voucher");
  });
});
