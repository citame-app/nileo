import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { auditLog, staffProfile, staffTimeEntry } from "@sob/db";
import { eq, sql } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  NOW,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";

let clock = NOW.getTime();
let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let ana: Actor;
let manager: Actor;
let client: Actor;
const call = (who: Actor, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who.cookie);
const advance = (minutes: number) => {
  clock += minutes * 60_000;
};
beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "time_clock", deps: { now: () => new Date(clock) } });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  clock = NOW.getTime();
  await t.reset();
  f = await seedFixtures(t.db);
  await t.db
    .update(staffProfile)
    .set({ accessPreset: "manager" })
    .where(eq(staffProfile.id, f.beaId));
  [owner, ana, manager, client] = await Promise.all([
    actor(t, "owner", "clock-owner@test.local"),
    actor(t, "staff", "clock-ana@test.local", { staffProfileId: f.anaId }),
    actor(t, "staff", "clock-bea@test.local", { staffProfileId: f.beaId }),
    actor(t, "client", "clock-client@test.local"),
  ]);
});

const period = "from=2026-03-01&to=2026-03-07";
const importedPeriod = "from=2026-03-16&to=2026-03-16";

async function importShortEntry() {
  const id = crypto.randomUUID();
  await t.db.insert(staffTimeEntry).values({
    id,
    staffId: f.anaId,
    startedAt: sql`${"2026-03-16T08:00:00.000900Z"}::timestamptz`,
    endedAt: sql`${"2026-03-16T08:01:00.000000Z"}::timestamptz`,
    source: "web",
  });
  return id;
}

test("imported entries just under one minute match the totals", async () => {
  const id = await importShortEntry();
  const list = await call(owner, `/admin/time-clock/entries?${importedPeriod}`);
  expect(await list.json()).toMatchObject({
    entries: [{ id, minutes: 0 }],
    totals: [{ staffId: f.anaId, minutes: 0 }],
  });
});

test("CSV exports an imported entry with microseconds exactly once", async () => {
  const id = await importShortEntry();
  const csv = await call(owner, `/admin/time-clock/entries/export?${importedPeriod}`);
  expect(csv.status).toBe(200);
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of csv.body!) {
    text += decoder.decode(chunk, { stream: true });
    if (text.indexOf(id) !== text.lastIndexOf(id)) break;
  }
  expect(text.trim().split("\r\n").slice(1)).toEqual([
    `"Ana","2026-03-16 05:00","2026-03-16 05:01","0","web","","","${id}"`,
  ]);
});

test("a professional clocks in and out and sees today's time and own entries", async () => {
  const idle = await call(ana, "/admin/time-clock");
  expect(idle.status).toBe(200);
  expect(await idle.json()).toMatchObject({ staffId: f.anaId, open: null, todayMinutes: 0 });

  const started = await call(ana, "/admin/time-clock/clock-in", "POST", { source: "web" });
  expect(started.status, await started.clone().text()).toBe(201);
  expect((await call(ana, "/admin/time-clock/clock-in", "POST", { source: "web" })).status).toBe(
    409,
  );
  advance(95);
  const status = (await (await call(ana, "/admin/time-clock")).json()) as {
    open: { id: string } | null;
    todayMinutes: number;
  };
  expect(status.open).not.toBeNull();
  expect(status.todayMinutes).toBe(95);

  const ended = await call(ana, "/admin/time-clock/clock-out", "POST", {
    source: "desktop",
    note: "Turno de mañana",
  });
  expect(ended.status, await ended.clone().text()).toBe(200);
  expect(await ended.json()).toMatchObject({ minutes: 95, note: "Turno de mañana" });
  expect((await call(ana, "/admin/time-clock/clock-out", "POST", { source: "web" })).status).toBe(
    409,
  );

  const list = (await (await call(ana, `/admin/time-clock/entries?${period}`)).json()) as {
    entries: unknown[];
    totals: { staffId: string; minutes: number; days: number; open: number }[];
  };
  expect(list.entries).toHaveLength(1);
  expect(list.totals).toEqual([
    expect.objectContaining({ staffId: f.anaId, minutes: 95, days: 1, open: 0 }),
  ]);
  const audits = await t.db.select().from(auditLog).where(eq(auditLog.entity, "staff_time_entry"));
  expect(audits.map((row) => row.action).sort()).toEqual([
    "time_clock.clock_in",
    "time_clock.clock_out",
  ]);
});

test("a punch from the Nileo app is recorded as such", async () => {
  const started = await call(ana, "/admin/time-clock/clock-in", "POST", { source: "app" });
  expect(started.status, await started.clone().text()).toBe(201);
  expect(await started.json()).toMatchObject({ source: "app", endedAt: null });
  expect((await call(ana, "/admin/time-clock/clock-in", "POST", { source: "phone" })).status).toBe(
    400,
  );
});

test("professionals only see their own record; clients and accounts without a profile cannot clock", async () => {
  expect((await call(ana, `/admin/time-clock/entries?${period}&staffId=${f.beaId}`)).status).toBe(
    403,
  );
  expect((await call(client, "/admin/time-clock")).status).toBe(403);
  expect((await call(owner, "/admin/time-clock/clock-in", "POST", { source: "web" })).status).toBe(
    409,
  );
  expect(await (await call(owner, "/admin/time-clock")).json()).toMatchObject({
    staffId: null,
    canManage: true,
  });
  const entry = {
    staffId: f.anaId,
    startedAt: "2026-03-01T08:00:00Z",
    endedAt: "2026-03-01T10:00:00Z",
    reason: "Olvidó fichar",
  };
  expect((await call(ana, "/admin/time-clock/entries", "POST", entry)).status).toBe(403);
});

test("managers add missed entries and correct times with an audited reason", async () => {
  await call(ana, "/admin/time-clock/clock-in", "POST", { source: "web" });
  advance(30);
  await call(manager, "/admin/time-clock/clock-in", "POST", { source: "web" });
  const missed = await call(manager, "/admin/time-clock/entries", "POST", {
    staffId: f.anaId,
    startedAt: "2026-03-01T08:00:00Z",
    endedAt: "2026-03-01T13:30:00Z",
    reason: "Olvidó fichar el domingo",
  });
  expect(missed.status, await missed.clone().text()).toBe(201);
  const created = (await missed.json()) as { id: string; version: number; source: string };
  expect(created.source).toBe("manual");

  const overlap = await call(manager, "/admin/time-clock/entries", "POST", {
    staffId: f.anaId,
    startedAt: "2026-03-01T13:00:00Z",
    endedAt: "2026-03-01T14:00:00Z",
    reason: "Duplicado",
  });
  expect(overlap.status).toBe(409);
  const future = await call(manager, "/admin/time-clock/entries", "POST", {
    staffId: f.anaId,
    startedAt: "2026-03-03T08:00:00Z",
    endedAt: "2026-03-03T09:00:00Z",
    reason: "Futuro",
  });
  expect(future.status).toBe(400);

  const corrected = await call(manager, `/admin/time-clock/entries/${created.id}`, "PUT", {
    version: created.version,
    startedAt: "2026-03-01T09:00:00Z",
    endedAt: "2026-03-01T13:30:00Z",
    reason: "Entró a las 10:00",
  });
  expect(corrected.status, await corrected.clone().text()).toBe(200);
  expect(await corrected.json()).toMatchObject({ minutes: 270, correction: "Entró a las 10:00" });
  const stale = await call(manager, `/admin/time-clock/entries/${created.id}`, "PUT", {
    version: created.version,
    startedAt: "2026-03-01T09:00:00Z",
    endedAt: "2026-03-01T13:00:00Z",
    reason: "Otra vez",
  });
  expect(stale.status).toBe(409);
  const [audit] = await t.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.action, "time_clock.corrected"));
  expect(audit?.metadata).toMatchObject({
    before: { startedAt: "2026-03-01T08:00:00.000Z" },
    after: { startedAt: "2026-03-01T09:00:00Z" },
    reason: "Entró a las 10:00",
  });

  const list = (await (await call(owner, `/admin/time-clock/entries?${period}`)).json()) as {
    entries: unknown[];
    totals: { staffId: string; minutes: number; open: number }[];
    total: number;
  };
  expect(list.total).toBe(3);
  expect(list.totals).toEqual([
    expect.objectContaining({ staffId: f.anaId, minutes: 270, open: 1 }),
    expect.objectContaining({ staffId: f.beaId, minutes: 0, open: 1 }),
  ]);

  const csv = await call(owner, `/admin/time-clock/entries/export?${period}`);
  expect(csv.status).toBe(200);
  const text = await csv.text();
  expect(text).toContain('"professional","started","ended","minutes"');
  expect(text).toContain('"Ana","2026-03-01 06:00","2026-03-01 10:30","270","manual"');
});
