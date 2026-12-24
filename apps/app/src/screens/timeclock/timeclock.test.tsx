import { describe, expect, open, test } from "nsh/test";

const server = "https://salon.example.com";
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";

const entry = (id: string, startedAt: string, endedAt: string | null, minutes: number | null) => ({
  id,
  staffId,
  staffName: "Ana",
  startedAt,
  endedAt,
  minutes,
  source: "web",
  note: null,
  correction: null,
  version: 1,
});

// Wednesday 9 December 2026, 10:00 in Madrid.
const NOW = "2026-12-09T09:00:00.000Z";
const yesterday = entry(
  "11111111-1111-4111-8111-111111111111",
  "2026-12-08T08:00:00.000Z",
  "2026-12-08T13:30:00.000Z",
  330,
);
const morning = entry(
  "22222222-2222-4222-8222-222222222222",
  "2026-12-09T07:00:00.000Z",
  "2026-12-09T08:15:00.000Z",
  75,
);

function setup(clockedIn: boolean, punches: { url: string; body: string }[], queries: string[]) {
  let open: ReturnType<typeof entry> | null = clockedIn
    ? entry("33333333-3333-4333-8333-333333333333", "2026-12-09T08:02:00.000Z", null, null)
    : null;
  const status = () => ({
    staffId,
    open,
    todayMinutes: 75 + (open ? 58 : 0),
    timezone: "Europe/Madrid",
    canManage: false,
  });
  const entries = () => [...(open ? [open] : []), morning, yesterday];
  return {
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
    [`GET ${server}/api/admin/time-clock`]: () => ({ body: status() }),
    [`GET ${server}/api/admin/time-clock/entries*`]: (request: { url: string }) => {
      queries.push(request.url);
      return {
        body: {
          from: "2026-12-07",
          to: "2026-12-09",
          timezone: "Europe/Madrid",
          entries: entries(),
          totals: [],
          total: entries().length,
          page: 1,
          pageSize: 25,
        },
      };
    },
    [`POST ${server}/api/admin/time-clock/clock-in`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      punches.push({ url: request.url, body: request.body ?? "" });
      open = entry("44444444-4444-4444-8444-444444444444", NOW, null, null);
      return { status: 201, body: open };
    },
    [`POST ${server}/api/admin/time-clock/clock-out`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      punches.push({ url: request.url, body: request.body ?? "" });
      const closed = { ...(open ?? morning), endedAt: NOW, minutes: 58, version: 2 };
      open = null;
      return { body: closed };
    },
  };
}

async function openTimeClock(clockedIn: boolean) {
  const punches: { url: string; body: string }[] = [];
  const queries: string[] = [];
  const app = await open("../../../App.tsx", {
    locale: "es-ES",
    // The system's tab bar takes no presses headless; the desktop sidebar has the same sections.
    platform: "macos",
    width: 1000,
    height: 1200,
    clock: { time: new Date(NOW) },
    storage: {
      "citame.account": JSON.stringify({
        server,
        deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
      }),
    },
    network: setup(clockedIn, punches, queries),
    modules: {
      "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
      "nsh-extra": { "Push.available": () => false },
    },
  });
  await app.waitFor("role:tab[Más]");
  await app.press("role:tab[Más]");
  await app.waitFor("id:open-time-clock");
  await app.press("id:open-time-clock");
  await app.waitFor("id:time-clock-status");
  return { app, punches, queries };
}

describe("time clock", () => {
  test("shows today's and this week's entries with totals", async () => {
    const { app, queries } = await openTimeClock(true);
    await app.waitFor("text:Fichado desde las 09:02");
    await app.waitFor("text:Ayer");
    const texts = app.texts();
    expect(texts).toContain("Llevas 0:58");
    expect(texts).toContain("Fichar salida");
    // Today 1:15 closed + 0:58 open; the week adds yesterday's 5:30.
    expect(texts).toContain("2:13");
    expect(texts).toContain("7:43");
    expect(texts).toContain("08:00 – 09:15");
    expect(texts).toContain("09:02 – ahora");
    expect(texts).toContain("En curso");
    expect(texts).toContain("09:00 – 14:30");
    expect(texts).toContain("5:30");
    // The week runs from Monday, for the user's own record.
    expect(queries[0]).toContain("from=2026-12-07");
    expect(queries[0]).toContain("to=2026-12-09");
    expect(queries[0]).toContain(`staffId=${staffId}`);
  });

  test("clocks in with one press", async () => {
    const { app, punches } = await openTimeClock(false);
    await app.waitFor("text:No has fichado");
    expect(app.texts()).toContain("Hoy llevas 1:15");
    await app.press("id:punch");
    await app.waitFor("text:Fichado desde las 10:00");
    expect(punches).toHaveLength(1);
    expect(punches[0]?.url).toBe(`${server}/api/admin/time-clock/clock-in`);
    expect(JSON.parse(punches[0]?.body ?? "{}")).toEqual({ source: "app" });
  });

  test("clocks out", async () => {
    const { app, punches } = await openTimeClock(true);
    await app.waitFor("text:Fichar salida");
    await app.press("id:punch");
    await app.waitFor("text:No has fichado");
    expect(punches[0]?.url).toBe(`${server}/api/admin/time-clock/clock-out`);
    expect(app.texts()).toContain("Fichar entrada");
  });
});
