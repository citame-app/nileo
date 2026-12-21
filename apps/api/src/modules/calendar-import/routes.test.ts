import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  availabilityResponseSchema,
  calendarResponseSchema,
  errorResponseSchema,
  externalCalendarsSchema,
} from "@sob/contracts";
import { appointment, timeOff } from "@sob/db";
import { and, isNotNull, isNull } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  MONDAY,
  NOW,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { refreshDueCalendars } from "./service";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let ana: Actor;
let clock = NOW;
let feed = "";
let status = 200;
let redirect: string | null = null;
let fetched: string[] = [];
let nextDownload: (() => Promise<Response>) | undefined;
const hosts: Record<string, string[]> = {
  "calendar.google.com": ["142.250.184.14"],
  "p55-caldav.icloud.com": ["17.248.177.67"],
  "intranet.example.com": ["10.0.0.5"],
};

const SECRET_URL =
  "https://calendar.google.com/calendar/ical/ana%40example.com/private-0123456789abcdef/basic.ics";

const ics = (...events: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    ...events.flatMap((e) => ["BEGIN:VEVENT", ...e.trim().split("\n"), "END:VEVENT"]),
    "END:VCALENDAR",
  ].join("\r\n");
// Monday 9 March, 09:00-11:00 in Buenos Aires (UTC-3).
const DENTIST = "UID:dentist\nSUMMARY:Dentista\nDTSTART:20260309T120000Z\nDTEND:20260309T140000Z";

beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "calendarimport",
    deps: {
      now: () => clock,
      calendarLookup: async (host) => {
        const found = hosts[host];
        if (!found) throw new Error("ENOTFOUND");
        return found;
      },
      calendarFetch: async (url) => {
        fetched.push(url);
        if (nextDownload) {
          const download = nextDownload;
          nextDownload = undefined;
          return download();
        }
        if (redirect) {
          const to = redirect;
          redirect = null;
          return new Response(null, { status: 302, headers: { location: to } });
        }
        return new Response(feed, { status, headers: { "content-type": "text/calendar" } });
      },
    },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  clock = NOW;
  feed = ics(DENTIST);
  status = 200;
  redirect = null;
  fetched = [];
  [owner, ana] = await Promise.all([
    actor(t, "owner", "cal-owner@example.com"),
    actor(t, "staff", "cal-ana@example.com", { staffProfileId: f.anaId }),
  ]);
});

const call = (who: Actor, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who.cookie);
async function code(res: Response) {
  return errorResponseSchema.parse(await res.json()).error.code;
}
async function connect(who: Actor, staffId: string, url = SECRET_URL, label = "Google personal") {
  return call(who, `/admin/staff-calendars/${staffId}`, "POST", { label, url });
}
async function anaSlots() {
  const res = await t.app.request(
    `/availability?serviceIds=${f.haircutId}&staffId=${f.anaId}&date=${MONDAY}`,
  );
  return availabilityResponseSchema.parse(await res.json()).slots.length;
}
const copies = () =>
  t.db
    .select()
    .from(timeOff)
    .where(and(isNotNull(timeOff.externalCalendarId), isNull(timeOff.deletedAt)));

test("a staff member imports their calendar and its busy times block online booking", async () => {
  expect(await anaSlots()).toBe(17);
  const res = await connect(ana, f.anaId, SECRET_URL.replace("https://", "webcal://"));
  expect(res.status, await res.clone().text()).toBe(201);
  const body = await res.text();
  // The secret address never comes back, only its host.
  expect(body).not.toContain("private-0123456789abcdef");
  const listed = externalCalendarsSchema.parse(JSON.parse(body));
  expect(listed.canManage).toBe(true);
  expect(listed.calendars[0]).toMatchObject({
    label: "Google personal",
    host: "calendar.google.com",
    busyCount: 1,
    lastError: null,
  });
  expect(fetched[0]).toStartWith("https://calendar.google.com/");

  // 09:00, 09:30, 10:00 and 10:30 overlap the dentist.
  expect(await anaSlots()).toBe(13);
  const [copy] = await copies();
  // The event title stays private: the salon sees the calendar's label.
  expect(copy?.reason).toBe("Google personal");

  const calendar = calendarResponseSchema.parse(
    await (
      await call(owner, "/appointments/calendar?from=2026-03-09T03:00:00Z&to=2026-03-10T03:00:00Z")
    ).json(),
  );
  expect(calendar.timeOff).toEqual([expect.objectContaining({ external: true })]);
  // Copied busy times are changed in the source calendar, not in Citame.
  const edit = await call(owner, `/admin/staff/${f.anaId}/time-off/${copy?.id}`, "DELETE");
  expect(await code(edit)).toBe("invalid_state");
});

test("refreshing keeps unchanged copies, moves changed ones and survives a failed read", async () => {
  await connect(ana, f.anaId);
  const [before] = await copies();
  feed = ics(
    DENTIST,
    "UID:gym\nDTSTART;TZID=America/Argentina/Buenos_Aires:20260310T180000\nDURATION:PT1H\nRRULE:FREQ=DAILY;COUNT=2",
  );
  clock = new Date(NOW.getTime() + 16 * 60_000);
  expect(
    await refreshDueCalendars({
      db: t.db,
      secret: t.config.auth.secret,
      now: () => clock,
      fetch: async () => new Response(feed),
      lookup: async () => ["142.250.184.14"],
    }),
  ).toBe(1);
  const after = await copies();
  expect(after).toHaveLength(3);
  expect(after.map((row) => row.id)).toContain(before?.id ?? "");

  // A calendar that stops answering keeps its last copy and reports the problem.
  status = 500;
  clock = new Date(clock.getTime() + 2 * 60_000);
  const res = await call(
    ana,
    `/admin/staff-calendars/${f.anaId}/${after[0]?.externalCalendarId}/refresh`,
    "POST",
  );
  const listed = externalCalendarsSchema.parse(await res.json());
  expect(listed.calendars[0]).toMatchObject({ lastError: "unreachable", busyCount: 3 });
  expect(await copies()).toHaveLength(3);

  // Manual refreshes are throttled to one a minute.
  const reads = fetched.length;
  await call(
    ana,
    `/admin/staff-calendars/${f.anaId}/${after[0]?.externalCalendarId}/refresh`,
    "POST",
  );
  expect(fetched.length).toBe(reads);
});

test("only public calendar addresses are read, redirects included", async () => {
  expect(await code(await connect(ana, f.anaId, "http://calendar.google.com/x.ics"))).toBe(
    "validation_error",
  );
  expect(await code(await connect(ana, f.anaId, "https://127.0.0.1/x.ics"))).toBe(
    "validation_error",
  );
  expect(await code(await connect(ana, f.anaId, "https://intranet.example.com/x.ics"))).toBe(
    "validation_error",
  );
  redirect = "https://intranet.example.com/secret.ics";
  expect(await code(await connect(ana, f.anaId))).toBe("validation_error");
  expect(fetched).toEqual([SECRET_URL]);
  feed = "<html>Sign in</html>";
  const page = await connect(ana, f.anaId);
  expect(errorResponseSchema.parse(await page.json()).error.message).toContain("iCal");
  expect(await copies()).toEqual([]);
});

test("staff manage only their own calendars; removing one frees the upcoming times", async () => {
  expect((await connect(ana, f.beaId)).status).toBe(403);
  const created = externalCalendarsSchema.parse(await (await connect(owner, f.anaId)).json());
  const id = created.calendars[0]?.id;
  // A booked appointment that overlaps an imported busy time is reported.
  await t.db.insert(appointment).values({
    staffId: f.anaId,
    clientId: f.clientId,
    startsAt: new Date("2026-03-09T12:30:00Z"),
    endsAt: new Date("2026-03-09T13:30:00Z"),
  });
  const listed = externalCalendarsSchema.parse(
    await (await call(ana, `/admin/staff-calendars/${f.anaId}`)).json(),
  );
  expect(listed.calendars[0]?.conflicts).toBe(1);

  for (const label of ["Two", "Three"])
    expect((await connect(owner, f.anaId, SECRET_URL, label)).status).toBe(201);
  expect(await code(await connect(owner, f.anaId, SECRET_URL, "Four"))).toBe("validation_error");

  const removed = await call(ana, `/admin/staff-calendars/${f.anaId}/${id}`, "DELETE");
  expect(externalCalendarsSchema.parse(await removed.json()).calendars).toHaveLength(2);
  expect((await copies()).filter((row) => row.externalCalendarId === id)).toEqual([]);
});

test.each([200, 500])(
  "a stale refresh (%i) cannot replace newer calendar data or errors",
  async (statusCode) => {
    await connect(ana, f.anaId);
    const [copy] = await copies();
    const path = `/admin/staff-calendars/${f.anaId}/${copy?.externalCalendarId}/refresh`;
    clock = new Date(+NOW + 120000);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    nextDownload = () => {
      started.resolve();
      return release.promise;
    };
    const old = call(ana, path, "POST");
    await started.promise;
    try {
      clock = new Date(+clock + 120000);
      feed = ics(DENTIST, "UID:gym\nDTSTART:20260310T120000Z\nDTEND:20260310T140000Z");
      expect((await call(ana, path, "POST")).status).toBe(200);
      expect(await copies()).toHaveLength(2);
    } finally {
      release.resolve(new Response(ics(), { status: statusCode }));
    }
    const listed = externalCalendarsSchema.parse(await (await old).json());
    expect(listed.calendars[0]).toMatchObject({ lastError: null, busyCount: 2 });
    expect(await copies()).toHaveLength(2);
  },
);
