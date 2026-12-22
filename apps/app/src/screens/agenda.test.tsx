import { describe, expect, open, test } from "nsh/test";

const server = "https://salon.example.com";
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";

function appointment(id: string, clientName: string, startsAt: string, endsAt: string) {
  return {
    id,
    staffId,
    clientId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    startsAt,
    endsAt,
    status: "booked",
    notes: null,
    version: 1,
    services: [
      {
        serviceId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
        name: "Manicura semipermanente",
        durationMinutes: 60,
        bufferMinutes: 0,
        priceCents: 2500,
        currency: "EUR",
      },
    ],
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    clientName,
    serviceNames: ["Manicura semipermanente"],
  };
}

// The clock says Wednesday 9 December 2026; the salon's week is Monday 7 to Sunday 13.
const lucia = appointment(
  "0f1e2d3c-4b5a-4968-8776-655443322110",
  "Lucía Martín",
  "2026-12-09T09:30:00.000Z",
  "2026-12-09T10:30:00.000Z",
);
const marta = appointment(
  "9e8d7c6b-5a49-4382-9716-0a1b2c3d4e5f",
  "Marta Gil",
  "2026-12-11T15:00:00.000Z",
  "2026-12-11T15:45:00.000Z",
);

function options(calendarUrls: string[]) {
  return {
    locale: "es-ES",
    clock: { time: new Date("2026-12-09T08:00:00Z") },
    storage: {
      "citame.account": JSON.stringify({
        server,
        deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
      }),
    },
    network: {
      [`POST ${server}/api/auth/app/token`]: {
        body: { access_token: "ca1.test", expires_in: 900, token_type: "Bearer" },
      },
      [`GET ${server}/api/me`]: {
        body: {
          user: { id: "u1", email: "ana@example.com", name: "Ana Pérez", role: "staff" },
          staffId,
          accessPreset: "professional",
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
      // As the API does: the appointments that start in the asked range.
      [`GET ${server}/api/appointments/calendar*`]: (request: { url: string }) => {
        calendarUrls.push(request.url);
        const url = new URL(request.url);
        const from = url.searchParams.get("from") ?? "";
        const to = url.searchParams.get("to") ?? "";
        return {
          body: {
            timezone: "Europe/Madrid",
            from,
            to,
            staff: [{ id: staffId, displayName: "Ana" }],
            appointments: [lucia, marta].filter((a) => {
              const at = new Date(a.startsAt).getTime();
              return at >= new Date(from).getTime() && at < new Date(to).getTime();
            }),
            timeOff: [],
            workingWindows: [],
          },
        };
      },
      [`GET ${server}/api/admin/notifications/inbox*`]: {
        body: { page: 1, pageSize: 20, total: 0, entries: [] },
      },
    },
    modules: {
      "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
      "nsh-extra": { "Push.available": () => false },
    },
  };
}

const lastRange = (urls: string[]) => {
  const url = new URL(urls[urls.length - 1] ?? "https://x");
  return { from: url.searchParams.get("from"), to: url.searchParams.get("to") };
};

describe("agenda", () => {
  test("the week view shows each day with its appointments, in one request", async () => {
    const urls: string[] = [];
    const app = await open("../../App.tsx", options(urls));
    await app.waitFor("text:Lucía Martín");
    expect(app.shows("text:Marta Gil")).toBe(false);

    await app.press("role:radio[Semana]");
    await app.waitFor("text:Marta Gil");
    expect(lastRange(urls)).toEqual({
      from: "2026-12-06T23:00:00.000Z",
      to: "2026-12-13T23:00:00.000Z",
    });
    expect(app.texts()).toContain("7 dic – 13 dic");
    expect(app.texts()).toContain("2 citas");
    expect(app.texts()).toContain("Lucía Martín");
    expect(app.texts()).toContain("10:30");
    expect(app.texts()).toContain("16:00");
    expect(app.shows("id:week-day-2026-12-07")).toBe(true);
    expect(app.texts()).toContain("Sin citas"); // Monday is free
    // Today is marked.
    expect(app.texts()).toContain("Hoy");

    // ‹ › move by a week.
    await app.press("id:agenda-next");
    await app.waitFor("text:14 dic – 20 dic");
    await app.waitUntil(() => lastRange(urls).from === "2026-12-13T23:00:00.000Z");
    await app.waitFor("text:Sin citas");
    expect(app.shows("text:Marta Gil")).toBe(false);
  });

  test("a day's header in the week opens that day", async () => {
    const urls: string[] = [];
    const app = await open("../../App.tsx", options(urls));
    await app.waitFor("text:Lucía Martín");
    await app.press("role:radio[Semana]");
    await app.waitFor("text:Marta Gil");

    await app.press("id:week-day-2026-12-11");
    await app.waitFor("text:Viernes, 11 de diciembre");
    await app.waitFor("text:Marta Gil");
    expect(app.shows("text:Lucía Martín")).toBe(false);
    expect(lastRange(urls)).toEqual({
      from: "2026-12-10T23:00:00.000Z",
      to: "2026-12-11T23:00:00.000Z",
    });
    expect(app.shows("id:strip-2026-12-11")).toBe(true);
  });

  test("the date strip jumps between the week's days, ‹ › move by a day", async () => {
    const urls: string[] = [];
    const app = await open("../../App.tsx", options(urls));
    await app.waitFor("text:Lucía Martín");
    expect(app.texts()).toContain("Miércoles, 9 de diciembre");
    for (const date of ["07", "08", "09", "10", "11", "12", "13"]) {
      expect(app.shows(`id:strip-2026-12-${date}`)).toBe(true);
    }
    expect(app.texts()).toContain("X");

    await app.press("id:strip-2026-12-11");
    await app.waitFor("text:Marta Gil");
    expect(app.texts()).toContain("Viernes, 11 de diciembre");
    expect(app.texts()).toContain("1 cita");

    await app.press("id:agenda-previous");
    await app.waitFor("text:Jueves, 10 de diciembre");
    await app.waitFor("text:Día libre");

    // Back to today.
    await app.press("id:agenda-today");
    await app.waitFor("text:Lucía Martín");
  });

  test("a sideways swipe on the list changes the day", async () => {
    const urls: string[] = [];
    const app = await open("../../App.tsx", options(urls));
    await app.waitFor("text:Lucía Martín");
    await app.drag("id:agenda-swipe", { x: -150 });
    await app.waitFor("text:Jueves, 10 de diciembre");
    await app.drag("id:agenda-swipe", { x: 150 });
    await app.waitFor("text:Miércoles, 9 de diciembre");
    await app.waitFor("text:Lucía Martín");
  });

  test("pressing the title picks any date from a calendar", async () => {
    const urls: string[] = [];
    const app = await open("../../App.tsx", options(urls));
    await app.waitFor("text:Lucía Martín");
    await app.press("id:agenda-title");
    await app.waitFor("text:Diciembre");
    expect(app.texts()).toContain("2026");
    await app.press("text:18");
    await app.waitFor("text:Viernes, 18 de diciembre");
    await app.waitUntil(() => lastRange(urls).from === "2026-12-17T23:00:00.000Z");
    expect(app.shows("id:strip-2026-12-14")).toBe(true);
  });
});

type Stub = { method: string; url: string; body?: string | null };

/** The agenda's network with an appointment's page, its changes and time off for blocking. */
function withActions(calls: Stub[]) {
  const base = options([]);
  const state = {
    appointment: lucia as Record<string, unknown>,
    timeOff: [] as Record<string, unknown>[],
  };
  const net = {
    ...base.network,
    [`GET ${server}/api/appointments/calendar*`]: (request: { url: string }) => {
      calls.push({ method: "GET", url: request.url });
      const url = new URL(request.url);
      return {
        body: {
          timezone: "Europe/Madrid",
          from: url.searchParams.get("from"),
          to: url.searchParams.get("to"),
          staff: [{ id: staffId, displayName: "Ana" }],
          appointments: [state.appointment],
          timeOff: state.timeOff,
          workingWindows: [],
        },
      };
    },
    [`GET ${server}/api/appointments/${lucia.id}/calendar-entry*`]: () => ({
      body: state.appointment,
    }),
    [`PATCH ${server}/api/appointments/${lucia.id}`]: (request: Stub) => {
      calls.push({ method: "PATCH", url: request.url, body: request.body });
      const body = JSON.parse(request.body ?? "{}");
      state.appointment = {
        ...lucia,
        status: "cancelled",
        version: 2,
        ...(body.cancellationReason || body.cancellationNote
          ? {
              cancellation: {
                reason: body.cancellationReason ?? null,
                note: body.cancellationNote ?? null,
              },
            }
          : {}),
      };
      return { body: state.appointment };
    },
    [`POST ${server}/api/admin/staff/${staffId}/time-off`]: (request: Stub) => {
      calls.push({ method: "POST", url: request.url, body: request.body });
      const body = JSON.parse(request.body ?? "{}");
      const entry = {
        id: "4e5f6a7b-8c9d-4e0f-9a1b-2c3d4e5f6a7b",
        staffId,
        reason: null,
        ...body,
      };
      state.timeOff = [entry];
      return { status: 201, body: { timeOff: entry, conflicts: [] } };
    },
  };
  return { ...base, network: net as NonNullable<Parameters<typeof open>[1]>["network"] };
}

const sentBodies = (calls: Stub[], method: string) =>
  calls.filter((call) => call.method === method).map((call) => JSON.parse(call.body ?? "{}"));

describe("appointment actions", () => {
  test("cancels with a reason and a message for the client, then shows them", async () => {
    const calls: Stub[] = [];
    const app = await open("../../App.tsx", withActions(calls));
    await app.waitFor("text:Lucía Martín");
    await app.press(`id:appointment-${lucia.id}`);
    await app.waitFor("id:cancel");
    await app.press("id:cancel");
    await app.waitFor("id:cancel-reason-salon_issue");
    expect(app.texts()).toContain("A petición de quien reservó");
    expect(app.texts()).toContain("Profesional no disponible");
    expect(app.texts()).toContain("Duplicada o error");
    expect(app.texts()).toContain("Otro");
    await app.press("id:cancel-reason-salon_issue");
    await app.type("id:cancel-message", "  Lo sentimos, te llamamos para buscar otra hora.  ");
    await app.press("id:cancel-confirm");
    await app.waitUntil(() => sentBodies(calls, "PATCH").length > 0);
    expect(sentBodies(calls, "PATCH")[0]).toEqual({
      version: 1,
      status: "cancelled",
      cancellationReason: "salon_issue",
      cancellationNote: "Lo sentimos, te llamamos para buscar otra hora.",
    });
    await app.waitFor("text:Enfermedad o imprevisto del centro");
    expect(app.texts()).toContain("Lo sentimos, te llamamos para buscar otra hora.");
    expect(app.texts()).toContain("Motivo de la cancelación");
  });

  test("cancels without a reason or message: neither is sent", async () => {
    const calls: Stub[] = [];
    const app = await open("../../App.tsx", withActions(calls));
    await app.waitFor("text:Lucía Martín");
    await app.press(`id:appointment-${lucia.id}`);
    await app.waitFor("id:cancel");
    await app.press("id:cancel");
    await app.waitFor("id:cancel-message");
    await app.type("id:cancel-message", "   ");
    await app.press("id:cancel-confirm");
    await app.waitUntil(() => sentBodies(calls, "PATCH").length > 0);
    expect(sentBodies(calls, "PATCH")[0]).toEqual({ version: 1, status: "cancelled" });
    await app.waitFor("text:Cancelada");
    expect(app.shows("text:Motivo de la cancelación")).toBe(false);
  });

  test("blocks a time of the day for the professional and shows it in the agenda", async () => {
    const calls: Stub[] = [];
    const app = await open("../../App.tsx", withActions(calls));
    await app.waitFor("text:Lucía Martín");
    const loads = () => calls.filter((call) => call.method === "GET").length;
    await app.waitFor("id:block-time");
    await app.press("id:block-time");
    await app.waitFor("id:block-start");
    await app.press("id:block-start");
    await app.press("id:block-start-h12");
    await app.press("id:block-start-m00");
    await app.press("id:block-start-done");
    await app.press("id:block-end");
    await app.press("id:block-end-h13");
    await app.press("id:block-end-m30");
    await app.press("id:block-end-done");
    await app.type("id:block-reason", "Formación");
    const before = loads();
    await app.press("id:block-save");
    await app.waitUntil(() => sentBodies(calls, "POST").length > 0);
    expect(calls.find((call) => call.method === "POST")?.url).toBe(
      `${server}/api/admin/staff/${staffId}/time-off`,
    );
    // Wednesday 9 December, 12:00 to 13:30 in Madrid.
    expect(sentBodies(calls, "POST")[0]).toEqual({
      startsAt: "2026-12-09T11:00:00.000Z",
      endsAt: "2026-12-09T12:30:00.000Z",
      reason: "Formación",
    });
    await app.waitFor("id:agenda-list");
    await app.waitUntil(() => loads() > before);
    await app.waitFor("text:Formación");
    expect(app.texts()).toContain("Hora bloqueada");
    expect(app.texts()).toContain("12:00–13:30");
  });

  test("a blocked time needs its end after its start", async () => {
    const calls: Stub[] = [];
    const app = await open("../../App.tsx", withActions(calls));
    await app.waitFor("id:block-time");
    await app.press("id:block-time");
    await app.waitFor("id:block-end");
    await app.press("id:block-end");
    await app.press("id:block-end-h09");
    await app.press("id:block-end-done");
    await app.press("id:block-save");
    await app.waitFor("text:El fin tiene que ser después del inicio.");
    expect(sentBodies(calls, "POST")).toHaveLength(0);
  });
});
