import { describe, expect, open, test } from "nsh/test";

const server = "https://salon.example.com";
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const NOW = "2026-12-09T09:00:00.000Z";

const OFFERED = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WAITING = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OFFER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SERVICE = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";

const policy = (enabled: boolean) => ({
  enabled,
  depositKind: "fixed",
  depositValue: 1000,
  holdMinutes: 15,
  cancellationWindowMinutes: 1440,
  lateCancellationBasisPoints: 5000,
  noShowBasisPoints: 10000,
  trustedExempt: false,
  version: 1,
});

function entries(deposit: boolean) {
  const base = {
    serviceIds: [SERVICE],
    staffId: null,
    timezone: "Europe/Madrid",
    appointmentId: null,
    bookedAppointment: null,
    canManage: true,
    createdAt: "2026-12-01T10:00:00.000Z",
  };
  return [
    {
      ...base,
      id: OFFERED,
      clientId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      clientName: "Lucía Martín",
      serviceNames: ["Manicura semipermanente"],
      fromDate: "2026-12-10",
      toDate: "2026-12-12",
      fromTime: "10:00",
      toTime: "14:00",
      state: "offered",
      version: 4,
      offer: {
        id: OFFER,
        staffId,
        staffName: "Ana",
        startsAt: "2026-12-10T10:30:00.000Z",
        endsAt: "2026-12-10T11:30:00.000Z",
        expiresAt: "2026-12-09T09:30:00.000Z",
        priceCents: 2500,
        currency: "EUR",
        services: [
          {
            id: SERVICE,
            name: "Manicura semipermanente",
            durationMinutes: 60,
            bufferMinutes: 0,
            priceCents: 2500,
            currency: "EUR",
          },
        ],
        policy: policy(deposit),
      },
    },
    {
      ...base,
      id: WAITING,
      clientId: "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b",
      clientName: "Marta Gil",
      serviceNames: ["Corte", "Color"],
      fromDate: "2026-12-15",
      toDate: "2026-12-15",
      fromTime: "16:00",
      toTime: "20:00",
      state: "waiting",
      version: 2,
      offer: null,
    },
  ];
}

type Call = { url: string; body: unknown };

function network(calls: Call[], queries: string[], deposit = false) {
  const record = (request: { url: string; body?: string | null }) =>
    calls.push({ url: request.url, body: JSON.parse(request.body ?? "{}") });
  return {
    [`POST ${server}/api/auth/app/token`]: {
      body: { access_token: "ca1.test", expires_in: 900, token_type: "Bearer" },
    },
    [`GET ${server}/api/me`]: {
      body: {
        user: { id: "u1", email: "eva@example.com", name: "Eva Ruiz", role: "staff" },
        staffId,
        accessPreset: "receptionist",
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
        appointments: [],
        timeOff: [],
        workingWindows: [],
      },
    },
    [`GET ${server}/api/admin/notifications/inbox*`]: {
      body: { page: 1, pageSize: 20, total: 0, entries: [] },
    },
    [`GET ${server}/api/admin/waitlist*`]: (request: { url: string }) => {
      queries.push(request.url);
      // After a cancel or a decline the stub has nothing open left; a failed accept changes nothing.
      const list = calls.some((c) => !c.url.endsWith("/accept")) ? [] : entries(deposit);
      return {
        body: {
          entries: list,
          total: list.length,
          page: 1,
          pageSize: 20,
          policy: { enabled: true, offerMinutes: 30, version: 1 },
        },
      };
    },
    [`POST ${server}/api/admin/waitlist/*/accept`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      record(request);
      return { status: 409, body: { error: { code: "intake_required", message: "Forms" } } };
    },
    [`POST ${server}/api/admin/waitlist/*/decline`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      record(request);
      return { body: { ...entries(deposit)[0], state: "waiting", version: 5, offer: null } };
    },
    [`POST ${server}/api/admin/waitlist/*/cancel`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      record(request);
      return { body: { ...entries(deposit)[1], state: "cancelled", version: 3 } };
    },
  };
}

async function openWaitlist(deposit = false) {
  const calls: Call[] = [];
  const queries: string[] = [];
  const app = await open("../../../App.tsx", {
    locale: "es-ES",
    // The system's tab bar takes no presses headless; the desktop sidebar has the same sections.
    platform: "macos",
    width: 1000,
    height: 1400,
    clock: { time: new Date(NOW) },
    storage: {
      "citame.account": JSON.stringify({
        server,
        deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
      }),
    },
    network: network(calls, queries, deposit),
    modules: {
      "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
      "nsh-extra": { "Push.available": () => false },
    },
  });
  await app.waitFor("role:tab[Más]");
  await app.press("role:tab[Más]");
  await app.waitFor("id:open-waitlist");
  await app.press("id:open-waitlist");
  await app.waitFor("text:Lucía Martín");
  return { app, calls, queries };
}

describe("waitlist", () => {
  test("lists the open requests with what and when they want", async () => {
    const { app, queries } = await openWaitlist();
    const texts = app.texts();
    expect(texts).toContain("Hueco ofrecido");
    expect(texts).toContain("Manicura semipermanente");
    expect(texts).toContain("Del 10 dic al 12 dic · de 10:00 a 14:00");
    expect(texts).toContain("Marta Gil");
    expect(texts).toContain("Esperando");
    expect(texts).toContain("Corte · Color");
    expect(texts).toContain("15 dic · de 16:00 a 20:00");
    expect(app.shows(`id:accept-${OFFERED}`)).toBe(true);
    expect(app.shows(`id:accept-${WAITING}`)).toBe(false);
    expect(queries[0]).toContain("active=true");
  });

  test("cancels a request after confirming, with its version", async () => {
    const { app, calls } = await openWaitlist();
    app.onDialog((dialog) =>
      dialog.title === "¿Cancelar esta solicitud?" ? "Cancelar solicitud" : null,
    );
    await app.press(`id:cancel-${WAITING}`);
    await app.waitFor("text:Nadie está esperando");
    expect(calls).toEqual([
      { url: `${server}/api/admin/waitlist/${WAITING}/cancel`, body: { version: 2 } },
    ]);
  });

  test("keeps the request when the confirmation is dismissed", async () => {
    const { app, calls } = await openWaitlist();
    app.onDialog(() => "Mantener");
    await app.press(`id:cancel-${WAITING}`);
    await app.wait(100);
    expect(calls).toEqual([]);
    expect(app.texts()).toContain("Marta Gil");
  });

  test("declines an offer so the client keeps waiting", async () => {
    const { app, calls } = await openWaitlist();
    app.onDialog(() => "Rechazar oferta");
    await app.press(`id:decline-${OFFERED}`);
    await app.waitFor("text:Nadie está esperando");
    expect(calls).toEqual([
      {
        url: `${server}/api/admin/waitlist/${OFFERED}/decline`,
        body: { version: 4, offerId: OFFER, requeue: true },
      },
    ]);
  });

  test("books the offered slot and explains when forms are needed", async () => {
    const { app, calls } = await openWaitlist();
    app.onDialog((dialog) => {
      expect(dialog.message).toContain("Lucía Martín tendrá cita el");
      expect(dialog.message).toContain("con Ana");
      return "Reservar este hueco";
    });
    await app.press(`id:accept-${OFFERED}`);
    await app.waitFor(
      "text:Estos servicios piden rellenar formularios antes. Resérvalo desde la web.",
    );
    const body = calls[0]?.body as Record<string, unknown>;
    expect(calls[0]?.url).toBe(`${server}/api/admin/waitlist/${OFFERED}/accept`);
    expect(body.version).toBe(4);
    expect(body.offerId).toBe(OFFER);
    expect(body.expectedTotalCents).toBe(2500);
    expect(String(body.idempotencyKey).length).toBeGreaterThan(8);
  });

  test("a slot with a deposit is left to who can waive it", async () => {
    const { app } = await openWaitlist(true);
    expect(app.shows(`id:accept-${OFFERED}`)).toBe(false);
    expect(app.texts()).toContain(
      "Este hueco pide señal; debe reservarlo alguien que pueda eximirla.",
    );
  });

  test("opens a new booking for the client", async () => {
    const { app } = await openWaitlist();
    await app.press(`id:book-${WAITING}`);
    await app.waitFor("id:waitlist", { state: "gone" });
  });
});
