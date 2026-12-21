import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { integrationAppointmentSchema } from "@sob/contracts";
import {
  appointment,
  appointmentService,
  auditLog,
  clientProfile,
  integrationApiKey,
  salonSettings,
  service,
} from "@sob/db";
import { eq } from "drizzle-orm";
import {
  type ApiTest,
  actor,
  type Fixtures,
  json,
  MONDAY,
  MONDAY_0900,
  seedFixtures,
  setupApiTest,
} from "../../test/helpers";
import { callTool, listTools } from "../../test/oauth";

let t: ApiTest;
let fx: Fixtures;
let ownerCookie: string;

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "integrations" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  fx = await seedFixtures(t.db);
  ownerCookie = (await actor(t, "owner", "owner@example.com")).cookie;
});

const ALL = ["catalog:read", "bookings:read", "bookings:write"];
const PHONE = "+34600112233";

async function createKey(scopes: string[] = ALL, extra: Record<string, unknown> = {}) {
  const res = await json(
    t.app,
    "/admin/api-keys",
    "POST",
    { name: "Centralita", scopes, ...extra },
    ownerCookie,
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; secret: string; prefix: string };
}

function call(
  key: string | null,
  path: string,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return t.app.request(`/integrations/v1${path}`, {
    method,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const booking = (over: Record<string, unknown> = {}) => ({
  name: "Marta",
  phone: PHONE,
  serviceIds: [fx.haircutId],
  staffId: fx.anaId,
  startsAt: MONDAY_0900,
  requestId: crypto.randomUUID(),
  ...over,
});

describe("key management", () => {
  test("the owner creates a key, sees its secret once and only its hash is stored", async () => {
    const key = await createKey();
    expect(key.secret).toStartWith("ctm_");
    expect(key.secret.length).toBeGreaterThan(40);

    const list = await json(t.app, "/admin/api-keys", "GET", undefined, ownerCookie);
    const text = await list.text();
    expect(list.status).toBe(200);
    expect(text).toContain("Centralita");
    expect(text).toContain(key.prefix);
    expect(text).not.toContain(key.secret);

    const [row] = await t.db.select().from(integrationApiKey);
    expect(JSON.stringify(row)).not.toContain(key.secret);
  });

  test("only the owner manages keys", async () => {
    for (const role of ["staff", "client"] as const) {
      const who = await actor(t, role, `${role}@example.com`);
      const res = await json(t.app, "/admin/api-keys", "GET", undefined, who.cookie);
      expect(res.status).toBe(403);
    }
    expect((await json(t.app, "/admin/api-keys", "GET")).status).toBe(401);
  });

  test("a revoked key and an expired key stop working", async () => {
    const key = await createKey();
    expect((await call(key.secret, "/services")).status).toBe(200);
    const res = await json(t.app, `/admin/api-keys/${key.id}`, "DELETE", undefined, ownerCookie);
    expect(res.status).toBe(204);
    expect((await call(key.secret, "/services")).status).toBe(401);

    const old = await createKey(ALL, { expiresAt: "2026-03-01T00:00:00.000Z" });
    expect((await call(old.secret, "/services")).status).toBe(401);
  });

  test("missing, forged and session-only calls are refused", async () => {
    expect((await call(null, "/services")).status).toBe(401);
    expect((await call("ctm_forged", "/services")).status).toBe(401);
    expect((await call(null, "/services", "GET", undefined, { cookie: ownerCookie })).status).toBe(
      401,
    );
  });

  test("a key does not open the dashboard API", async () => {
    const key = await createKey();
    const res = await t.app.request("/admin/clients", {
      headers: { authorization: `Bearer ${key.secret}` },
    });
    expect([401, 403]).toContain(res.status);
  });

  test("each scope is enforced", async () => {
    const { secret } = await createKey(["catalog:read"]);
    expect((await call(secret, "/services")).status).toBe(200);
    expect((await call(secret, `/appointments?phone=${encodeURIComponent(PHONE)}`)).status).toBe(
      403,
    );
    expect((await call(secret, "/appointments", "POST", booking())).status).toBe(403);
  });
});

describe("REST", () => {
  test("lists prices and free times", async () => {
    const { secret } = await createKey();
    const catalog = (await (await call(secret, "/services")).json()) as {
      timezone: string;
      services: { id: string; name: string; priceCents: number; currency: string }[];
      staff: { id: string; displayName: string }[];
    };
    expect(catalog.timezone).toBe("America/Argentina/Buenos_Aires");
    expect(catalog.services.find((s) => s.id === fx.haircutId)).toMatchObject({
      name: "Haircut",
      priceCents: 10000,
    });
    expect(catalog.staff.map((s) => s.displayName).sort()).toEqual(["Ana", "Bea"]);

    const free = await call(secret, `/availability?date=${MONDAY}&serviceIds=${fx.haircutId}`);
    const body = (await free.json()) as { slots: { startsAt: string }[] };
    expect(body.slots.map((s) => s.startsAt)).toContain(MONDAY_0900);
  });

  test("books by name and phone, safely retried, and records who did it", async () => {
    const { secret, id } = await createKey();
    const request = booking({ phone: "600 11 22 33" });
    const first = await call(secret, "/appointments", "POST", request);
    expect(first.status).toBe(201);
    const created = (await first.json()) as { appointment: { id: string; status: string } };
    expect(created.appointment.status).toBe("booked");

    const retry = await call(secret, "/appointments", "POST", request);
    expect(retry.status).toBe(200);
    expect(await t.db.select().from(appointment)).toHaveLength(1);

    const [client] = await t.db.select().from(clientProfile).where(eq(clientProfile.name, "Marta"));
    expect(client?.phone).toBe(PHONE);
    const audit = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "integration.appointment_create"));
    expect(audit[0]?.metadata).toMatchObject({ keyId: id });
  });

  test("reused requestId rejects a changed booking while preserving equivalent retries", async () => {
    const { secret } = await createKey();
    const request = booking({ staffId: undefined });
    expect((await call(secret, "/appointments", "POST", request)).status).toBe(201);
    for (const change of [
      { startsAt: "2026-03-09T15:00:00.000Z" },
      { staffId: fx.anaId },
      { serviceIds: [fx.colorId] },
      { name: "Ana" },
      { priceTermsAccepted: true },
    ]) {
      const r = await call(secret, "/appointments", "POST", { ...request, ...change });
      expect(r.status).toBe(409);
      expect(await r.json()).toMatchObject({ error: { code: "booking_intent_conflict" } });
    }
    const retry = await call(secret, "/appointments", "POST", {
      ...request,
      phone: "600 11 22 33",
    });
    expect(retry.status).toBe(200);
    expect(await t.db.select().from(appointment)).toHaveLength(1);
  });

  test("a returning caller keeps the same client record however the number was written", async () => {
    await t.db
      .update(clientProfile)
      .set({ phone: "600 11 22 33" })
      .where(eq(clientProfile.id, fx.clientId));
    const { secret } = await createKey();
    expect((await call(secret, "/appointments", "POST", booking())).status).toBe(201);
    const [row] = await t.db.select().from(appointment);
    expect(row?.clientId).toBe(fx.clientId);
  });

  test("manual confirmation and its deadline survive booking, lookup and retries", async () => {
    await t.db
      .update(salonSettings)
      .set({ onlineApprovalRequired: true, onlineApprovalExpiryHours: 12 });
    const { secret } = await createKey();
    const request = booking();
    const response = await call(secret, "/appointments", "POST", request);
    expect(response.status).toBe(201);
    const created = (await response.json()) as { appointment: unknown };
    const pending = {
      id: request.requestId,
      status: "booked",
      approvalState: "pending",
      approvalExpiresAt: "2026-03-03T00:00:00.000Z",
    };
    expect(integrationAppointmentSchema.parse(created.appointment)).toMatchObject(pending);
    const retry = await callTool(t.app, secret, "create_appointment", request);
    expect(retry.data).toMatchObject({ replayed: true, appointment: pending });
    const found = await callTool(t.app, secret, "find_appointments", { phone: PHONE });
    expect(found.data).toMatchObject({ appointments: [pending] });
  });

  test("REST and MCP distinguish an unknown imported price from a reviewed price", async () => {
    const { secret } = await createKey();
    const request = booking();
    expect((await call(secret, "/appointments", "POST", request)).status).toBe(201);
    await t.db
      .update(appointmentService)
      .set({ currency: "EUR", priceCents: 0, sourceUnpriced: true })
      .where(eq(appointmentService.appointmentId, request.requestId));

    const check = async (price: { priceCents: number; sourceUnpriced?: true }) => {
      const response = await call(secret, `/appointments?phone=${encodeURIComponent(PHONE)}`);
      const found = await callTool(t.app, secret, "find_appointments", { phone: PHONE });
      const body = (await response.json()) as { appointments: unknown[] };
      for (const result of [body.appointments[0], found.data?.appointments[0]]) {
        const appointment = integrationAppointmentSchema.parse(result);
        expect(appointment.id).toBe(request.requestId);
        expect(appointment.services).toEqual([{ name: "Haircut", currency: "EUR", ...price }]);
      }
    };
    await check({ priceCents: 0, sourceUnpriced: true });
    await t.db
      .update(appointmentService)
      .set({ reviewedPriceCents: 3650 })
      .where(eq(appointmentService.appointmentId, request.requestId));
    await check({ priceCents: 3650 });
  });

  test("finds and cancels only the caller's upcoming appointments", async () => {
    const { secret } = await createKey();
    const made = (await (await call(secret, "/appointments", "POST", booking())).json()) as {
      appointment: { id: string };
    };
    const found = await call(secret, `/appointments?phone=${encodeURIComponent("600112233")}`);
    const body = (await found.json()) as { appointments: { id: string }[] };
    expect(body.appointments.map((a) => a.id)).toEqual([made.appointment.id]);
    expect(JSON.stringify(body)).not.toContain("Marta");

    const stranger = await call(secret, `/appointments/${made.appointment.id}/cancel`, "POST", {
      phone: "+34699999999",
    });
    expect(stranger.status).toBe(404);

    const mine = await call(secret, `/appointments/${made.appointment.id}/cancel`, "POST", {
      phone: PHONE,
    });
    expect(mine.status).toBe(200);
    const [row] = await t.db.select().from(appointment);
    expect(row?.status).toBe("cancelled");
  });

  test("follows the online booking rules", async () => {
    const { secret } = await createKey();
    // Not a time on offer.
    const odd = booking({ startsAt: "2026-03-09T12:10:00.000Z" });
    expect((await call(secret, "/appointments", "POST", odd)).status).toBe(409);

    await t.db.update(salonSettings).set({ onlineBookingEnabled: false });
    const paused = await call(secret, "/appointments", "POST", booking());
    expect(paused.status).toBe(409);
    expect(await paused.text()).toContain("online_booking_paused");
    await t.db.update(salonSettings).set({ onlineBookingEnabled: true });

    await t.db.update(service).set({ onlineBooking: false }).where(eq(service.id, fx.haircutId));
    expect((await call(secret, "/appointments", "POST", booking())).status).toBe(403);
    expect(await t.db.select().from(appointment)).toHaveLength(0);
  });

  test("does not book a slot that needs a deposit it cannot collect", async () => {
    await t.db.update(service).set({ currency: "EUR" });
    const policy = await json(
      t.app,
      "/admin/settings/booking-policy",
      "PUT",
      {
        enabled: true,
        depositKind: "percent",
        depositValue: 2500,
        holdMinutes: 15,
        cancellationWindowMinutes: 1440,
        lateCancellationBasisPoints: 2500,
        noShowBasisPoints: 5000,
        trustedExempt: true,
        version: 1,
      },
      ownerCookie,
    );
    expect(policy.status, await policy.clone().text()).toBe(200);
    const { secret } = await createKey();
    const res = await call(secret, "/appointments", "POST", booking());
    expect(res.status).toBe(409);
    expect(await t.db.select().from(appointment)).toHaveLength(0);
  });
});

describe("MCP with an API key", () => {
  test("offers only the tools the key allows", async () => {
    const full = await createKey();
    expect((await listTools(t.app, full.secret)).sort()).toEqual([
      "cancel_appointment",
      "create_appointment",
      "find_appointments",
      "find_availability",
      "list_services",
      "quote_appointment_price",
    ]);
    const reader = await createKey(["catalog:read"]);
    expect((await listTools(t.app, reader.secret)).sort()).toEqual([
      "find_availability",
      "list_services",
      "quote_appointment_price",
    ]);
  });

  test("books, finds and cancels for the person calling", async () => {
    const { secret } = await createKey();
    const made = await callTool(t.app, secret, "create_appointment", booking());
    expect(made.isError).toBe(false);
    const found = await callTool(t.app, secret, "find_appointments", { phone: PHONE });
    expect(found.data?.appointments).toHaveLength(1);
    const cancelled = await callTool(t.app, secret, "cancel_appointment", {
      appointmentId: found.data?.appointments[0].id,
      phone: PHONE,
    });
    expect(cancelled.isError).toBe(false);
  });

  test("the caller's number from the voice platform limits what the model can reach", async () => {
    const { secret } = await createKey();
    await callTool(t.app, secret, "create_appointment", booking());
    const asCaller = async (number: string, args: Record<string, unknown>) => {
      const res = await t.app.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-customer-number": number,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "find_appointments", arguments: args },
        }),
      });
      return (await res.json()) as {
        result: { isError?: boolean; structuredContent?: { appointments: unknown[] } };
      };
    };
    expect((await asCaller(PHONE, {})).result.structuredContent?.appointments).toHaveLength(1);
    expect((await asCaller("+34699999999", { phone: PHONE })).result.isError).toBe(true);
    expect(
      (await asCaller("+34699999999", {})).result.structuredContent?.appointments,
    ).toHaveLength(0);
  });

  test("a revoked key gets 401", async () => {
    const key = await createKey();
    await json(t.app, `/admin/api-keys/${key.id}`, "DELETE", undefined, ownerCookie);
    const res = await t.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${key.secret}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });
});
