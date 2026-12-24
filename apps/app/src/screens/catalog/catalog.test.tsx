import { describe, expect, open, test } from "nsh/test";

const server = "https://salon.example.com";
const api = `${server}/api`;
const ownerStaffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const luciaId = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const serviceId = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
const newServiceId = "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a";
const timeOffId = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
const newTimeOffId = "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c";
const appointmentId = "8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e";
const clientId = "9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const revision = "a".repeat(64);

const manicure = {
  id: serviceId,
  name: "Manicura semipermanente",
  description: null,
  category: "Uñas",
  durationMinutes: 60,
  bufferMinutes: 0,
  priceCents: 2500,
  currency: "EUR",
  active: true,
  staffIds: [ownerStaffId],
  version: 3,
  onlineBooking: true,
};

const staff = [
  {
    id: ownerStaffId,
    displayName: "Eva",
    active: true,
    userId: "u1",
    serviceIds: [serviceId],
  },
  {
    id: luciaId,
    displayName: "Lucía",
    active: true,
    userId: "u2",
    accessPreset: "professional",
    accessVersion: 1,
    serviceIds: [],
  },
];

const hours = [
  { weekday: 1, startTime: "10:00", endTime: "14:00" },
  { weekday: 1, startTime: "16:00", endTime: "20:00" },
];

const holiday = {
  id: timeOffId,
  staffId: luciaId,
  startsAt: "2026-12-23T23:00:00.000Z",
  endsAt: "2026-12-25T23:00:00.000Z",
  reason: "Navidad",
};

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

type Request = { url: string; body?: string | null };

function network(calls: Call[]) {
  const record = (method: string, request: Request) =>
    calls.push({ method, url: request.url, body: JSON.parse(request.body || "{}") });
  return {
    [`POST ${api}/auth/app/token`]: {
      body: { access_token: "ca1.test", expires_in: 900, token_type: "Bearer" },
    },
    [`GET ${api}/me`]: {
      body: {
        user: { id: "u1", email: "eva@example.com", name: "Eva Ruiz", role: "owner" },
        staffId: ownerStaffId,
        accessPreset: null,
        clientId: null,
        phone: null,
      },
    },
    [`GET ${api}/salon`]: {
      body: {
        name: "Salón Prueba",
        timezone: "Europe/Madrid",
        slotGranularityMinutes: 15,
        minNoticeMinutes: 0,
        maxDaysAhead: 60,
      },
    },
    [`GET ${api}/appointments/calendar*`]: {
      body: {
        timezone: "Europe/Madrid",
        from: "2026-12-08T23:00:00.000Z",
        to: "2026-12-09T23:00:00.000Z",
        staff: [{ id: ownerStaffId, displayName: "Eva" }],
        appointments: [],
        timeOff: [],
        workingWindows: [],
      },
    },
    [`GET ${api}/admin/notifications/inbox*`]: {
      body: { page: 1, pageSize: 20, total: 0, entries: [] },
    },
    [`GET ${api}/admin/services`]: { body: { services: [manicure] } },
    [`GET ${api}/admin/settings`]: {
      body: {
        name: "Salón Prueba",
        timezone: "Europe/Madrid",
        slotGranularityMinutes: 15,
        minNoticeMinutes: 0,
        maxDaysAhead: 60,
        reminderFirstLeadMinutes: 1440,
        reminderSecondLeadMinutes: 120,
        defaultServiceTaxBasisPoints: 2100,
        defaultProductTaxBasisPoints: 2100,
      },
    },
    [`POST ${api}/admin/services`]: (request: Request) => {
      record("POST", request);
      const body = JSON.parse(request.body || "{}");
      return { status: 201, body: { ...manicure, ...body, id: newServiceId, version: 1 } };
    },
    [`PUT ${api}/admin/services/${serviceId}/configuration`]: (request: Request) => {
      record("PUT", request);
      const body = JSON.parse(request.body || "{}");
      return { body: { ...manicure, ...body.service, version: 4 } };
    },
    [`GET ${api}/admin/staff`]: { body: { staff, canEditPortraits: true } },
    [`PATCH ${api}/admin/staff/${luciaId}`]: (request: Request) => {
      record("PATCH", request);
      const body = JSON.parse(request.body || "{}");
      return { body: { ...staff.find((member) => member.id === luciaId), ...body } };
    },
    [`GET ${api}/admin/staff/${luciaId}/capacity`]: {
      body: {
        staffId: luciaId,
        version: 1,
        maxConcurrent: 1,
        effectiveAt: "2026-01-01T00:00:00.000Z",
      },
    },
    [`GET ${api}/admin/staff/${luciaId}/access/reviewed`]: {
      body: {
        generation: "g1",
        accountId: "u2",
        accountEmail: "lucia@example.com",
        access: { staffId: luciaId, preset: "professional", version: 1, accountRole: "staff" },
      },
    },
    [`GET ${api}/admin/staff/${luciaId}/working-hours`]: {
      body: { staffId: luciaId, hours, revision, conflicts: [] },
    },
    [`PUT ${api}/admin/staff/${luciaId}/working-hours`]: (request: Request) => {
      record("PUT", request);
      const body = JSON.parse(request.body || "{}");
      return {
        body: {
          staffId: luciaId,
          hours: body.hours,
          revision: "b".repeat(64),
          conflicts: [
            {
              appointmentId,
              clientId,
              startsAt: "2026-12-15T08:00:00.000Z",
              endsAt: "2026-12-15T09:00:00.000Z",
              reasons: ["outside_working_hours"],
            },
          ],
        },
      };
    },
    [`GET ${api}/admin/staff/${luciaId}/time-off*`]: { body: { timeOff: [holiday] } },
    [`POST ${api}/admin/staff/${luciaId}/time-off`]: (request: Request) => {
      record("POST", request);
      const body = JSON.parse(request.body || "{}");
      return {
        status: 201,
        body: {
          timeOff: { id: newTimeOffId, staffId: luciaId, reason: null, ...body },
          conflicts: [],
        },
      };
    },
    [`PUT ${api}/admin/staff/${luciaId}/access/reviewed`]: (request: Request) => {
      record("PUT", request);
      return {
        body: {
          generation: "g1",
          accountId: "u2",
          accountEmail: "lucia@example.com",
          access: { staffId: luciaId, preset: "receptionist", version: 2, accountRole: "staff" },
        },
      };
    },
    [`GET ${api}/admin/staff/${luciaId}/date-shifts*`]: {
      body: {
        staffId: luciaId,
        timezone: "Europe/Madrid",
        days: Array.from({ length: 14 }, (_, i) => ({
          date: `2026-12-${String(7 + i).padStart(2, "0")}`,
          version: 0,
          ranges: i === 4 ? [{ startTime: "10:00", endTime: "21:00" }] : null,
          effectiveRanges:
            i % 7 === 0 ? hours.map(({ startTime, endTime }) => ({ startTime, endTime })) : [],
        })),
        conflicts: [],
      },
    },
    [`GET ${api}/admin/peak-prices`]: { body: { version: 2, generation: "g1", rules: [] } },
    [`PUT ${api}/admin/peak-prices`]: (request: Request) => {
      record("PUT", request);
      return { body: JSON.parse(request.body || "{}") };
    },
    [`PUT ${api}/admin/resources/${newTimeOffId}`]: (request: Request) => {
      record("PUT", request);
      return { body: { ...JSON.parse(request.body || "{}"), id: newTimeOffId, version: 2 } };
    },
    [`GET ${api}/admin/resources`]: {
      body: {
        resources: [
          {
            id: newTimeOffId,
            name: "Cabina láser",
            kind: "room",
            capacity: 1,
            active: true,
            version: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    },
    [`DELETE ${api}/admin/staff/${luciaId}/time-off/${timeOffId}`]: (request: Request) => {
      record("DELETE", request);
      return { body: { timeOff: holiday, conflicts: [] } };
    },
  };
}

async function openMore(calls: Call[]) {
  const app = await open("../../../App.tsx", {
    locale: "es-ES",
    platform: "macos" as const,
    width: 1100,
    height: 800,
    clock: { time: new Date("2026-12-09T11:00:00Z") },
    storage: {
      "citame.account": JSON.stringify({
        server,
        deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
      }),
    },
    network: network(calls),
    modules: {
      "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
      "nsh-extra": { "Push.available": () => false },
    },
  });
  await app.waitFor("id:agenda");
  await app.press("role:tab[Más]");
  await app.waitFor("id:open-catalog-services");
  return app;
}

const sent = (calls: Call[], method: string, path: string) =>
  calls.filter((call) => call.method === method && call.url.endsWith(path));

describe("catalog", () => {
  test("creates a service with its time, price and professional", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-catalog-services");
    await app.waitFor(`id:service-${serviceId}`);
    expect(app.texts()).toContain("Manicura semipermanente");

    await app.press("id:service-add");
    await app.waitFor("id:service-name");
    await app.type("id:service-name", "Pedicura spa");
    await app.type("id:service-category", "Pies");
    await app.clear("id:service-duration");
    await app.type("id:service-duration", "45");
    await app.type("id:service-price", "30,50");
    await app.press("id:service-tax-1000");
    await app.press(`id:service-staff-${ownerStaffId}`);
    await app.press("id:service-save");
    await app.waitFor(`id:service-${serviceId}`);

    const created = sent(calls, "POST", "/admin/services");
    expect(created.length).toBe(1);
    expect(created[0]?.body).toEqual({
      name: "Pedicura spa",
      category: "Pies",
      description: null,
      durationMinutes: 45,
      bufferMinutes: 0,
      priceType: "fixed",
      priceCents: 3050,
      currency: "EUR",
      onlineBooking: true,
      homeVisit: false,
      taxBasisPoints: 1000,
      taxExemption: null,
      staffIds: [ownerStaffId],
    });
  });

  test("says what is wrong before sending an invalid service", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-catalog-services");
    await app.waitFor("id:service-add");
    await app.press("id:service-add");
    await app.waitFor("id:service-name");
    await app.type("id:service-name", "Tinte");
    await app.type("id:service-price", "veinte");
    await app.press("id:service-save");
    await app.waitFor("text:Escribe un precio válido, como 25 o 25,50.");
    expect(sent(calls, "POST", "/admin/services").length).toBe(0);
  });

  test("edits a service with the version it showed", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-catalog-services");
    await app.waitFor(`id:service-${serviceId}`);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:service-price");
    await app.clear("id:service-price");
    await app.type("id:service-price", "28");
    // No rate of its own: it follows the salon default, which the editor names.
    await app.waitFor("text:Por defecto (21 %)");
    await app.press("id:service-online");
    await app.press("id:service-save");
    await app.waitFor(`id:service-${serviceId}`);

    const saved = sent(calls, "PUT", `/admin/services/${serviceId}/configuration`);
    expect(saved.length).toBe(1);
    expect(saved[0]?.body).toEqual({
      version: 3,
      service: {
        name: "Manicura semipermanente",
        category: "Uñas",
        description: null,
        durationMinutes: 60,
        bufferMinutes: 0,
        priceType: "fixed",
        priceCents: 2800,
        currency: "EUR",
        onlineBooking: false,
        homeVisit: false,
        taxBasisPoints: null,
        taxExemption: null,
      },
      staffIds: [ownerStaffId],
    });
  });

  test("saves weekly hours with a split shift copied to another day", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-catalog-team");
    await app.waitFor(`id:member-${luciaId}`);
    await app.press(`id:member-${luciaId}`);
    await app.waitFor("id:member-hours");
    await app.press("id:member-hours");
    await app.waitFor("id:hours-day-1");

    // Tuesday on, then Monday's split shift copied to it.
    await app.press("id:hours-day-2");
    await app.waitFor("id:hours-copy-1");
    await app.press("id:hours-copy-1");
    await app.press("id:hours-save");
    await app.waitFor("id:hours-conflicts");
    expect(app.texts()).toContain("Horario guardado.");
    expect(app.texts()).toContain("1 cita queda fuera");

    const saved = sent(calls, "PUT", `/admin/staff/${luciaId}/working-hours`);
    expect(saved.length).toBe(1);
    expect(saved[0]?.body).toEqual({
      hours: [
        { weekday: 1, startTime: "10:00", endTime: "14:00" },
        { weekday: 1, startTime: "16:00", endTime: "20:00" },
        { weekday: 2, startTime: "10:00", endTime: "14:00" },
        { weekday: 2, startTime: "16:00", endTime: "20:00" },
      ],
      expectedRevision: revision,
    });
  });

  test("adds a day off and deletes a holiday after confirming", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-catalog-team");
    await app.waitFor(`id:member-${luciaId}`);
    await app.press(`id:member-${luciaId}`);
    await app.waitFor("id:member-time-off");
    await app.press("id:member-time-off");
    await app.waitFor(`id:time-off-${timeOffId}`);
    expect(app.texts()).toContain("Navidad");

    await app.press("id:time-off-add");
    await app.waitFor("id:time-off-reason");
    await app.type("id:time-off-reason", "Médico");
    await app.press("id:time-off-save");
    await app.waitFor("id:time-off-notice");

    const created = sent(calls, "POST", `/admin/staff/${luciaId}/time-off`);
    expect(created.length).toBe(1);
    // The whole salon day of 9 December in Madrid.
    expect(created[0]?.body).toEqual({
      startsAt: "2026-12-08T23:00:00.000Z",
      endsAt: "2026-12-09T23:00:00.000Z",
      reason: "Médico",
    });

    const asked: string[] = [];
    app.onDialog((dialog) => {
      asked.push(dialog.title ?? "");
      return "Eliminar";
    });
    await app.press(`id:time-off-delete-${timeOffId}`);
    await app.waitFor("text:Ausencia eliminada.");
    expect(asked).toEqual(["¿Eliminar esta ausencia?"]);
    expect(sent(calls, "DELETE", `/time-off/${timeOffId}`).length).toBe(1);
  });

  test("edits a person's public profile and hides them from online booking", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-catalog-team");
    await app.waitFor(`id:member-${luciaId}`);
    await app.press(`id:member-${luciaId}`);
    await app.waitFor("id:member-job-title");
    await app.type("id:member-job-title", "Estilista sénior");
    await app.type("id:member-bio", "Especialista en color.");
    await app.press("id:member-name-save");
    await app.waitFor("text:Guardado.");
    await app.press("id:member-online-bookable");

    const saved = sent(calls, "PATCH", `/admin/staff/${luciaId}`);
    expect(saved[0]?.body).toEqual({ jobTitle: "Estilista sénior", bio: "Especialista en color." });
    await app.waitUntil(() => sent(calls, "PATCH", `/admin/staff/${luciaId}`).length === 2);
    expect(sent(calls, "PATCH", `/admin/staff/${luciaId}`)[1]?.body).toEqual({
      onlineBookable: false,
    });
  });

  test("gives a resource its own opening hours", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-catalog-resources");
    await app.waitFor("text:Cabina láser");
    await app.press("text:Cabina láser");
    await app.waitFor("id:resource-own-hours");
    await app.press("id:resource-own-hours");
    await app.waitFor("id:resource-hours-1");
    await app.type("id:resource-hours-1", "10:00-14:00, 16:00-20:00");
    await app.press("id:resource-save");
    await app.waitUntil(() => sent(calls, "PUT", `/admin/resources/${newTimeOffId}`).length === 1);
    expect(sent(calls, "PUT", `/admin/resources/${newTimeOffId}`)[0]?.body).toMatchObject({
      weeklyHours: [
        { weekday: 1, startTime: "10:00", endTime: "14:00" },
        { weekday: 1, startTime: "16:00", endTime: "20:00" },
      ],
    });
  });

  test("changes a person's access as the owner", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-catalog-team");
    await app.waitFor(`id:member-${luciaId}`);
    await app.press(`id:member-${luciaId}`);
    await app.waitFor("id:member-preset-receptionist");
    expect(app.texts()).toContain("Cuenta: lucia@example.com");
    await app.press("id:member-preset-receptionist");
    await app.press("id:member-preset-save");
    await app.waitFor("text:Guardado.");

    const saved = sent(calls, "PUT", `/admin/staff/${luciaId}/access/reviewed`);
    expect(saved.length).toBe(1);
    expect(saved[0]?.body).toEqual({
      generation: "g1",
      accountId: "u2",
      version: 1,
      preset: "receptionist",
    });

    await app.press("id:member-date-shifts");
    await app.waitFor("id:shifts-day-2026-12-11");
    expect(app.texts()).toContain("Especial");
  });

  test("adds a peak price rule and lists the resources", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-catalog-peak-prices");
    await app.waitFor("id:peak-add");
    await app.press("id:peak-add");
    await app.waitFor("id:peak-0-percent");
    await app.clear("id:peak-0-percent");
    await app.type("id:peak-0-percent", "12,5");
    await app.press("id:peak-save");
    await app.waitFor("text:Guardado.");

    const saved = sent(calls, "PUT", "/admin/peak-prices");
    expect(saved.length).toBe(1);
    expect(saved[0]?.body).toEqual({
      version: 2,
      generation: "g1",
      rules: [
        {
          weekday: 6,
          startMinute: 600,
          endMinute: 840,
          increaseBasisPoints: 1250,
          serviceIds: [],
        },
      ],
    });

    await app.back();
    await app.press("id:open-catalog-resources");
    await app.waitFor("text:Cabina láser");
  });
});
