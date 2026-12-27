import { describe, expect, open, test } from "nsh/test";
import { zonedStart } from "./parts";

const server = "https://salon.example.com";
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const otherStaffId = "8b7c2d3e-4f5a-4b6c-9d7e-8f9a0b1c2d3e";
const serviceId = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const clientId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const createdId = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";

const appointment = {
  id: "0f1e2d3c-4b5a-4968-8776-655443322110",
  staffId,
  clientId,
  startsAt: "2026-12-09T09:30:00.000Z",
  endsAt: "2026-12-09T10:30:00.000Z",
  status: "booked",
  notes: null,
  version: 3,
  services: [
    {
      serviceId,
      name: "Manicura semipermanente",
      durationMinutes: 60,
      bufferMinutes: 0,
      priceCents: 2500,
      currency: "EUR",
    },
  ],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  clientName: "Lucía Martín",
  serviceNames: ["Manicura semipermanente"],
};

const service = {
  id: serviceId,
  name: "Manicura semipermanente",
  description: null,
  durationMinutes: 60,
  bufferMinutes: 0,
  priceCents: 2500,
  currency: "EUR",
};

const client = {
  id: clientId,
  name: "Lucía Martín",
  phone: "600111222",
  email: null,
  notes: null,
  createdAt: "2026-01-01T10:00:00.000Z",
  updatedAt: "2026-01-01T10:00:00.000Z",
  appointmentCount: 4,
  lastVisitAt: null,
};

const slot = (startsAt: string, endsAt: string, staff = staffId) => ({
  staffId: staff,
  startsAt,
  endsAt,
});

type Request = { method: string; url: string; body?: string | null };

function network(
  role: "receptionist" | "professional",
  options: {
    posts?: string[];
    patches?: string[];
    createResponse?: (request: Request) => { status?: number; body: unknown };
    slots?: (staff: string) => ReturnType<typeof slot>[];
    family?: { id: string; name: string; relationship: string }[];
    combinations?: unknown[];
    series?: string[];
  } = {},
) {
  const created = { ...appointment, id: createdId, startsAt: "2026-12-09T13:00:00.000Z" };
  const freeTimes = (request: Request) => {
    const staff = new URL(request.url).searchParams.get("staffId") ?? staffId;
    return {
      body: {
        date: "2026-12-09",
        timezone: "Europe/Madrid",
        slots: options.slots?.(staff) ?? [
          slot("2026-12-09T13:00:00.000Z", "2026-12-09T14:00:00.000Z", staff),
          slot("2026-12-09T14:00:00.000Z", "2026-12-09T15:00:00.000Z", staff),
        ],
      },
    };
  };
  return {
    [`POST ${server}/api/auth/app/token`]: {
      body: { access_token: "ca1.test", expires_in: 900, token_type: "Bearer" },
    },
    [`GET ${server}/api/me`]: {
      body: {
        user: { id: "u1", email: "ana@example.com", name: "Ana Pérez", role: "staff" },
        staffId,
        accessPreset: role,
        clientId: null,
        phone: null,
      },
    },
    [`GET ${server}/api/salon`]: {
      body: {
        name: "Salón Prueba",
        timezone: "Europe/Madrid",
        slotGranularityMinutes: 15,
        minNoticeMinutes: 0,
        maxDaysAhead: 60,
      },
    },
    [`GET ${server}/api/appointments/calendar*`]: {
      body: {
        timezone: "Europe/Madrid",
        from: "2026-12-08T23:00:00.000Z",
        to: "2026-12-09T23:00:00.000Z",
        staff: [{ id: staffId, displayName: "Ana" }],
        appointments: [appointment],
        timeOff: [],
        workingWindows: [],
      },
    },
    [`GET ${server}/api/appointments/catalog`]: { body: { services: [service] } },
    [`GET ${server}/api/staff`]: {
      body: {
        staff: [
          { id: staffId, displayName: "Ana", serviceIds: [serviceId] },
          { id: otherStaffId, displayName: "Marta", serviceIds: [serviceId] },
        ],
      },
    },
    [`GET ${server}/api/admin/clients*`]: (request: Request) =>
      new URL(request.url).pathname.endsWith(`/clients/${clientId}`)
        ? { body: { client, appointments: [] } }
        : { body: { page: 1, pageSize: 8, total: 1, clients: [client] } },
    // The team reads every free time, also when the salon avoids gaps online.
    [`GET ${server}/api/appointments/team-availability*`]: freeTimes,
    [`GET ${server}/api/appointments/combination-availability*`]: freeTimes,
    [`GET ${server}/api/appointments/${appointment.id}/availability*`]: {
      body: {
        date: "2026-12-09",
        timezone: "Europe/Madrid",
        slots: [
          slot("2026-12-09T09:30:00.000Z", "2026-12-09T10:30:00.000Z"),
          slot("2026-12-09T10:00:00.000Z", "2026-12-09T11:00:00.000Z"),
        ],
      },
    },
    [`GET ${server}/api/appointments/peak-price*`]: (request: Request) => {
      const query = new URL(request.url).searchParams;
      const combinationId = query.get("combinationId");
      return {
        body: {
          startsAt: query.get("startsAt"),
          review: null,
          services: (query.get("serviceIds") ?? "").split(",").map((id) => ({
            serviceId: id,
            currency: "EUR",
            baseCents: combinationId ? 1500 : 2500,
            surchargeCents: 0,
            priceCents: combinationId ? 1500 : 2500,
          })),
          ...(combinationId
            ? { combination: { id: combinationId, version: 2, reviewHash: "c".repeat(64) } }
            : {}),
        },
      };
    },
    [`GET ${server}/api/admin/client-family/*`]: {
      body: { members: options.family ?? [] },
    },
    [`GET ${server}/api/appointments/combinations`]: {
      body: { combinations: options.combinations ?? [] },
    },
    [`POST ${server}/api/appointments/series/preview`]: (request: Request) => {
      const input = JSON.parse(request.body ?? "{}");
      return {
        body: {
          reviewHash: "d".repeat(64),
          timezone: "Europe/Madrid",
          perVisitCents: 2500,
          currency: "EUR",
          policy: {
            enabled: false,
            depositKind: "percent",
            depositValue: 2000,
            holdMinutes: 15,
            cancellationWindowMinutes: 1440,
            lateCancellationBasisPoints: 0,
            noShowBasisPoints: 0,
            trustedExempt: true,
            version: 1,
          },
          occurrences: Array.from({ length: input.count }, (_, i) => ({
            startsAt: new Date(Date.parse(input.startsAt) + i * 7 * 86_400_000).toISOString(),
            endsAt: new Date(
              Date.parse(input.startsAt) + i * 7 * 86_400_000 + 3_600_000,
            ).toISOString(),
            available: true,
          })),
        },
      };
    },
    [`POST ${server}/api/appointments/series`]: (request: Request) => {
      options.series?.push(request.body ?? "");
      return {
        status: 201,
        body: {
          id: "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c",
          timezone: "Europe/Madrid",
          cadence: "weekly",
          interval: 1,
          appointments: [created],
        },
      };
    },
    [`POST ${server}/api/appointments`]: (request: Request) => {
      options.posts?.push(request.body ?? "");
      return options.createResponse?.(request) ?? { status: 201, body: created };
    },
    [`GET ${server}/api/appointments/${createdId}/calendar-entry*`]: { body: created },
    [`GET ${server}/api/appointments/${appointment.id}/calendar-entry*`]: { body: appointment },
    [`PATCH ${server}/api/appointments/${appointment.id}`]: (request: Request) => {
      options.patches?.push(request.body ?? "");
      return { body: { ...appointment, startsAt: "2026-12-09T10:00:00.000Z", version: 4 } };
    },
    [`GET ${server}/api/admin/notifications/inbox*`]: {
      body: { page: 1, pageSize: 20, total: 0, entries: [] },
    },
  };
}

const options = (net: ReturnType<typeof network>) => ({
  locale: "es-ES",
  clock: { time: new Date("2026-12-09T08:00:00Z") },
  storage: {
    "citame.account": JSON.stringify({
      server,
      deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
    }),
  },
  network: net,
  modules: {
    "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
    "nsh-extra": { "Push.available": () => false },
  },
});

describe("new booking", () => {
  test("rejects a missing hour instead of silently shifting the booking", () => {
    expect(zonedStart("2027-03-28", "02:30", "Europe/Madrid")).toBe(null);
    expect(zonedStart("2027-03-28", "03:30", "Europe/Madrid")).toBe("2027-03-28T01:30:00.000Z");
    expect(zonedStart("2027-03-28", "23:30", "Europe/Madrid")).toBe("2027-03-28T21:30:00.000Z");
  });

  test("books an existing client at a free time", async () => {
    const posts: string[] = [];
    const app = await open("../../../App.tsx", options(network("receptionist", { posts })));
    await app.waitFor("id:new-booking");
    await app.press("id:new-booking");
    await app.waitFor("id:client-search");
    await app.type("id:client-search", "luc");
    await app.waitFor(`id:client-${clientId}`);
    await app.press(`id:client-${clientId}`);
    await app.waitFor("id:change-client");

    await app.waitFor(`id:service-${serviceId}`);
    await app.type("id:service-filter", "sémi mani");
    await app.press(`id:service-${serviceId}`);
    // The agenda's professional comes chosen; another one is offered.
    await app.waitFor(`id:staff-${otherStaffId}`);
    await app.waitFor("id:slot-14:00");
    expect(app.texts()).toContain("15:00");
    await app.press("id:slot-14:00");
    await app.waitFor("text:Con Ana");
    expect(app.texts()).toContain("25,00\u00a0€");
    expect(app.texts()).toContain("1 h en total");
    expect(app.texts()).toContain("Salida 15:00");
    await app.waitFor("id:checkout-time");
    await app.clear("id:checkout-time");
    await app.type("id:checkout-time", "15:15");
    await app.waitFor("text:Salida 15:15");

    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:book");
    await app.waitFor("id:appointment");
    expect(JSON.parse(posts[0] ?? "{}")).toEqual({
      lastServiceMinutes: 75,
      staffId,
      serviceIds: [serviceId],
      startsAt: "2026-12-09T13:00:00.000Z",
      clientId,
    });
  });

  test("a day with many free times asks for the hour first", async () => {
    // Every five minutes from 10:00 to 13:55, the salon's time.
    const net = network("receptionist", {
      slots: (staff) =>
        Array.from({ length: 48 }, (_, i) => {
          const start = Date.UTC(2026, 11, 9, 9) + i * 300_000;
          return slot(
            new Date(start).toISOString(),
            new Date(start + 3_600_000).toISOString(),
            staff,
          );
        }),
    });
    const app = await open("../../../App.tsx", options(net));
    await app.waitFor("id:new-booking");
    await app.press("id:new-booking");
    await app.waitFor(`id:service-${serviceId}`);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:slot-10:55");
    expect(app.shows("id:slot-11:00")).toBe(false);
    await app.press("id:hour-13");
    await app.waitFor("id:slot-13:05");
    expect(app.shows("id:slot-10:55")).toBe(false);
    await app.press("id:slot-13:05");
    await app.waitFor("text:Con Ana");
  });

  test("a group only offers the times free for every person", async () => {
    // Marta is free only at 14:00; Ana also at 15:00.
    const net = network("receptionist", {
      slots: (staff) =>
        staff === otherStaffId
          ? [slot("2026-12-09T13:00:00.000Z", "2026-12-09T14:00:00.000Z", staff)]
          : [
              slot("2026-12-09T13:00:00.000Z", "2026-12-09T14:00:00.000Z", staff),
              slot("2026-12-09T14:00:00.000Z", "2026-12-09T15:00:00.000Z", staff),
            ],
    });
    const app = await open("../../../App.tsx", options(net));
    await app.waitFor("id:new-booking");
    await app.press("id:new-booking");
    await app.waitFor("id:client-search");
    await app.type("id:client-search", "luc");
    await app.waitFor(`id:client-${clientId}`);
    await app.press(`id:client-${clientId}`);
    await app.waitFor(`id:service-${serviceId}`);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:slot-15:00");
    await app.press("id:slot-15:00");

    await app.waitFor("id:guest-add");
    await app.press("id:guest-add");
    await app.waitFor("id:guest-name-0");
    await app.type("id:guest-name-0", "Carmen Ruiz");
    // The same professional and services as the first person: the same times.
    expect(app.shows("id:slot-15:00")).toBe(true);
    await app.press(`id:staff-${otherStaffId} >> nth=1`);
    await app.waitUntil(() => !app.shows("id:slot-15:00"));
    expect(app.shows("id:slot-14:00")).toBe(true);
    // The time chosen before is no longer free for everyone.
    expect(app.enabled("id:book")).toBe(false);
    expect(
      app
        .requests()
        .some(
          (request) =>
            request.url.includes("/api/appointments/team-availability") &&
            request.url.includes(`staffId=${otherStaffId}`),
        ),
    ).toBe(true);
  });

  test("books a new client with her phone and notes", async () => {
    const posts: string[] = [];
    const app = await open("../../../App.tsx", options(network("receptionist", { posts })));
    await app.waitFor("id:new-booking");
    await app.press("id:new-booking");
    await app.waitFor("text:Ficha nueva");
    await app.press("text:Ficha nueva");
    await app.waitFor("id:client-name");
    await app.type("id:client-name", "Carmen Ruiz");
    await app.type("id:client-phone", "600333444");
    await app.press(`id:service-${serviceId}`);
    await app.waitFor(`id:staff-${otherStaffId}`);
    await app.press(`id:staff-${otherStaffId}`);
    await app.waitFor("id:slot-15:00");
    await app.press("id:slot-15:00");
    await app.waitFor("id:notes");
    await app.type("id:notes", "Primera visita");
    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:book");
    await app.waitFor("id:appointment");
    expect(JSON.parse(posts[0] ?? "{}")).toEqual({
      staffId: otherStaffId,
      serviceIds: [serviceId],
      startsAt: "2026-12-09T14:00:00.000Z",
      client: { name: "Carmen Ruiz", phone: "600333444" },
      notes: "Primera visita",
    });
  });

  test("books a visit without a client", async () => {
    const posts: string[] = [];
    const app = await open("../../../App.tsx", options(network("receptionist", { posts })));
    await app.waitFor("id:new-booking");
    await app.press("id:new-booking");
    await app.waitFor("text:Sin cliente");
    await app.press("text:Sin cliente");
    await app.waitFor(
      "text:La cita se reserva y se cobra igual. Puedes apuntar quién vino más tarde, desde la cita.",
    );
    expect(app.shows("id:client-search")).toBe(false);
    expect(app.shows("id:client-name")).toBe(false);
    await app.waitFor(`id:service-${serviceId}`);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:slot-14:00");
    await app.press("id:slot-14:00");
    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:book");
    await app.waitFor("id:appointment");
    expect(JSON.parse(posts[0] ?? "{}")).toEqual({
      staffId,
      serviceIds: [serviceId],
      startsAt: "2026-12-09T13:00:00.000Z",
      client: { name: "Sin cliente", anonymous: true },
    });
  });

  test("shows the total as soon as a service is chosen, before the time", async () => {
    const app = await open("../../../App.tsx", options(network("receptionist")));
    await app.waitFor("id:new-booking");
    await app.press("id:new-booking");
    await app.waitFor(`id:service-${serviceId}`);
    expect(app.shows("id:total")).toBe(false);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:total");
    expect(app.texts("id:total")).toEqual(["25,00\u00a0€"]);
    // The button to book stays beside it, waiting for the rest.
    expect(app.enabled("id:book")).toBe(false);
  });

  test("a taken time refreshes the free times and says so", async () => {
    const posts: string[] = [];
    let availabilityCalls = 0;
    const net = network("professional", {
      posts,
      createResponse: () => ({
        status: 409,
        body: { error: { code: "slot_taken", message: "The selected time slot is taken" } },
      }),
      slots: () => {
        availabilityCalls += 1;
        return availabilityCalls === 1
          ? [
              slot("2026-12-09T13:00:00.000Z", "2026-12-09T14:00:00.000Z"),
              slot("2026-12-09T14:00:00.000Z", "2026-12-09T15:00:00.000Z"),
            ]
          : [slot("2026-12-09T14:00:00.000Z", "2026-12-09T15:00:00.000Z")];
      },
    });
    const app = await open("../../../App.tsx", options(net));
    await app.waitFor("id:new-booking");
    await app.press("id:new-booking");
    await app.waitFor("id:client-search");
    await app.type("id:client-search", "luc");
    await app.waitFor(`id:client-${clientId}`);
    await app.press(`id:client-${clientId}`);
    await app.waitFor(`id:service-${serviceId}`);
    await app.press(`id:service-${serviceId}`);
    // A professional books into her own calendar: no choice of professional.
    await app.waitFor("id:slot-14:00");
    expect(app.shows(`id:staff-${otherStaffId}`)).toBe(false);
    await app.press("id:slot-14:00");
    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:book");
    await app.waitFor("text:Esa hora se acaba de ocupar. Aquí tienes las que siguen libres.");
    await app.waitUntil(() => !app.shows("id:slot-14:00"));
    expect(app.shows("id:slot-15:00")).toBe(true);
    expect(app.enabled("id:book")).toBe(false);
    expect(posts).toHaveLength(1);
  });
});

describe("new booking follow-ups", () => {
  async function pickLucia(app: Awaited<ReturnType<typeof open>>) {
    await app.waitFor("id:new-booking");
    await app.press("id:new-booking");
    await app.waitFor("id:client-search");
    await app.type("id:client-search", "luc");
    await app.waitFor(`id:client-${clientId}`);
    await app.press(`id:client-${clientId}`);
    await app.waitFor("id:change-client");
  }

  test("picking a different date clears the old time and requests the chosen day", async () => {
    const app = await open("../../../App.tsx", options(network("receptionist")));
    await pickLucia(app);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:slot-14:00");
    await app.press("id:slot-14:00");
    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:booking-date");
    await app.waitFor("text:Diciembre");
    await app.press("text:18");
    await app.waitUntil(() =>
      app
        .requests()
        .some(
          (request) =>
            request.url.includes("/team-availability?") && request.url.includes("date=2026-12-18"),
        ),
    );
    expect(app.enabled("id:book")).toBe(false);
    expect(app.shows("id:slot-14:00")).toBe(false);
    expect(app.shows("id:day-2026-12-19")).toBe(true);
    await app.press("id:booking-date");
    await app.waitFor("text:Diciembre");
    await app.press("text:9");
    await app.waitFor("id:slot-14:00");
    expect(app.enabled("id:book")).toBe(false);
  });

  test("books for a family member of the client", async () => {
    const posts: string[] = [];
    const memberId = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
    const net = network("receptionist", {
      posts,
      family: [{ id: memberId, name: "Sara Martín", relationship: "child" }],
    });
    const app = await open("../../../App.tsx", options(net));
    await pickLucia(app);
    await app.waitFor(`id:attendee-${memberId}`);
    await app.press(`id:attendee-${memberId}`);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:slot-14:00");
    await app.press("id:slot-14:00");
    await app.waitFor("text:Reserva de Lucía Martín");
    expect(app.texts()).toContain("Sara Martín");
    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:book");
    await app.waitFor("id:appointment");
    expect(JSON.parse(posts[0] ?? "{}")).toEqual({
      staffId,
      serviceIds: [serviceId],
      startsAt: "2026-12-09T13:00:00.000Z",
      clientId,
      attendeeId: memberId,
    });
  });

  test("sends a message for the client with the confirmation", async () => {
    const posts: string[] = [];
    const app = await open("../../../App.tsx", options(network("receptionist", { posts })));
    await pickLucia(app);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:slot-14:00");
    await app.press("id:slot-14:00");
    await app.waitFor("id:client-message");
    expect(app.texts()).toContain("Mensaje para quien tiene la cita");
    await app.type("id:client-message", "  Trae el pelo limpio, por favor.  ");
    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:book");
    await app.waitFor("id:appointment");
    expect(JSON.parse(posts[0] ?? "{}")).toEqual({
      staffId,
      serviceIds: [serviceId],
      startsAt: "2026-12-09T13:00:00.000Z",
      clientId,
      clientMessage: "Trae el pelo limpio, por favor.",
    });
  });

  test("books again from an appointment with its client, services and professional", async () => {
    const posts: string[] = [];
    const net = network("receptionist", { posts });
    net[`GET ${server}/api/appointments/${appointment.id}/calendar-entry*`] = {
      body: { ...appointment, staffId: otherStaffId, status: "completed" },
    };
    const app = await open("../../../App.tsx", options(net));
    await app.waitFor("text:Lucía Martín");
    await app.press(`id:appointment-${appointment.id}`);
    await app.waitFor("id:rebook");
    await app.press("id:rebook");
    await app.waitFor("id:new-booking-page");
    await app.waitFor("id:change-client");
    // The same professional's free times for the same service.
    await app.waitFor("id:slot-15:00");
    expect(
      app
        .requests()
        .some(
          (r) =>
            r.url.includes("/api/appointments/team-availability") &&
            r.url.includes(`staffId=${otherStaffId}`) &&
            r.url.includes(serviceId),
        ),
    ).toBe(true);
    await app.press("id:slot-15:00");
    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:book");
    await app.waitFor("id:appointment");
    expect(JSON.parse(posts[0] ?? "{}")).toEqual({
      staffId: otherStaffId,
      serviceIds: [serviceId],
      startsAt: "2026-12-09T14:00:00.000Z",
      clientId,
    });
  });

  test("books another time inside the minimum notice", async () => {
    const posts: string[] = [];
    const app = await open("../../../App.tsx", options(network("receptionist", { posts })));
    await pickLucia(app);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:toggle-other-time");
    await app.press("id:toggle-other-time");
    await app.waitFor("id:other-time");
    await app.type("id:other-time", "9:7");
    await app.waitFor("text:Elige una hora válida para ese día, p. ej. 10:30.");
    expect(app.enabled("id:book")).toBe(false);
    await app.clear("id:other-time");
    await app.type("id:other-time", "09:15");
    await app.waitFor("text:Dentro del aviso mínimo");
    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:book");
    await app.waitFor("id:appointment");
    expect(JSON.parse(posts[0] ?? "{}")).toEqual({
      staffId,
      serviceIds: [serviceId],
      startsAt: "2026-12-09T08:15:00.000Z",
      clientId,
      override: true,
    });
  });

  test("books a fixed-price combination with the price it reviewed", async () => {
    const posts: string[] = [];
    const comboId = "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a";
    const pedicure = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
    const net = network("receptionist", {
      posts,
      combinations: [
        {
          id: comboId,
          name: "Mani + pedi",
          description: null,
          serviceIds: [serviceId, pedicure],
          active: true,
          bookable: true,
          version: 2,
          updatedAt: "2026-12-01T10:00:00.000Z",
          fixedTerms: { pricesCents: [1500, 1500], staffIds: [staffId] },
        },
      ],
    });
    net[`GET ${server}/api/appointments/catalog`] = {
      body: { services: [service, { ...service, id: pedicure, name: "Pedicura" }] },
    };
    net[`GET ${server}/api/staff`] = {
      body: {
        staff: [
          { id: staffId, displayName: "Ana", serviceIds: [serviceId, pedicure] },
          { id: otherStaffId, displayName: "Marta", serviceIds: [serviceId, pedicure] },
        ],
      },
    };
    const app = await open("../../../App.tsx", options(net));
    await pickLucia(app);
    await app.waitFor(`id:combo-${comboId}`);
    expect(app.texts()).toContain("Manicura semipermanente + Pedicura · 30,00\u00a0€");
    await app.press(`id:combo-${comboId}`);
    // Only the professionals of the combination, and the times for it.
    await app.waitFor("id:slot-14:00");
    expect(app.shows(`id:staff-${otherStaffId}`)).toBe(false);
    expect(
      app
        .requests()
        .some(
          (r) =>
            r.url.includes("/api/appointments/combination-availability") && r.url.includes(comboId),
        ),
    ).toBe(true);
    await app.press("id:slot-14:00");
    await app.waitFor("text:Combinación: Mani + pedi");
    await app.waitUntil(() => app.enabled("id:book"));
    expect(app.texts()).toContain("30,00\u00a0€");
    await app.press("id:book");
    await app.waitFor("id:appointment");
    expect(JSON.parse(posts[0] ?? "{}")).toEqual({
      staffId,
      serviceIds: [serviceId, pedicure],
      startsAt: "2026-12-09T13:00:00.000Z",
      clientId,
      combination: { id: comboId, version: 2, reviewHash: "c".repeat(64) },
    });
  });

  test("repeats a booking weekly after reviewing the dates", async () => {
    const series: string[] = [];
    const posts: string[] = [];
    const app = await open("../../../App.tsx", options(network("receptionist", { posts, series })));
    await pickLucia(app);
    await app.press(`id:service-${serviceId}`);
    await app.waitFor("id:slot-14:00");
    await app.press("id:slot-14:00");
    await app.waitFor("id:repeat-toggle");
    await app.press("id:repeat-toggle");
    await app.waitFor("id:count-4");
    await app.press("id:count-3");
    // The review waits for the notes to settle.
    await app.clock?.runFor(600);
    await app.waitFor("text:Mié, 23 dic, 14:00");
    expect(app.texts()).toContain("Mié, 16 dic, 14:00");
    expect(app.shows("text:Mié, 30 dic, 14:00")).toBe(false);
    expect(app.texts()).toContain("Visitas: 3, cada una a este precio");
    await app.waitUntil(() => app.enabled("id:book"));
    await app.press("id:book");
    await app.waitFor("id:appointment");
    expect(posts).toHaveLength(0);
    const body = JSON.parse(series[0] ?? "{}");
    expect(body).toMatchObject({
      staffId,
      serviceIds: [serviceId],
      startsAt: "2026-12-09T13:00:00.000Z",
      clientId,
      cadence: "weekly",
      interval: 1,
      count: 3,
      reviewHash: "d".repeat(64),
    });
    expect(body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    const preview = app
      .requests()
      .filter((r) => r.url.endsWith("/appointments/series/preview"))
      .at(-1);
    expect(JSON.parse(preview?.body ?? "{}").count).toBe(3);
  });
});

describe("reschedule", () => {
  test("moves an appointment with the version it showed", async () => {
    const patches: string[] = [];
    const app = await open("../../../App.tsx", options(network("professional", { patches })));
    await app.waitFor("text:Lucía Martín");
    await app.press(`id:appointment-${appointment.id}`);
    await app.waitFor("id:reschedule");
    await app.press("id:reschedule");
    await app.waitFor("id:slot-11:00");
    // Its own time shows as the current one and cannot be chosen again.
    expect(app.texts()).toContain("Actual");
    expect(app.enabled("id:slot-10:30")).toBe(false);
    expect(
      app
        .requests()
        .some((r) =>
          r.url.startsWith(
            `${server}/api/appointments/${appointment.id}/availability?serviceIds=${serviceId}`,
          ),
        ),
    ).toBe(true);
    await app.press("id:slot-11:00");
    await app.waitUntil(() => app.enabled("id:confirm-reschedule"));
    await app.press("id:confirm-reschedule");
    await app.waitUntil(() => patches.length > 0);
    await app.waitUntil(() => !app.shows("id:reschedule-page"));
    expect(JSON.parse(patches[0] ?? "{}")).toEqual({
      version: 3,
      startsAt: "2026-12-09T10:00:00.000Z",
    });
  });
});
