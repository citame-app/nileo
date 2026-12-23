import { expect, test } from "bun:test";
import { asc, desc, lte, sql } from "drizzle-orm";
import {
  clientProfile,
  emailDelivery,
  loyaltyLot,
  reminder,
  waitlistEntry,
} from "../../../../packages/db/src/schema";
import { schemaDDL } from "../schema";
import { sqliteStorage } from "./fixture.test-support";
import { createWorkerDb } from "./index";

test("client identity filters include every linked predecessor and reject cycles", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table client_profile(id text primary key, merged_into_id text);
    insert into client_profile values ('old','middle'), ('middle','new'), ('new',null), ('unrelated',null);
  `);
  const db = createWorkerDb(storage, () => {});
  expect(await db.execute(sql`select client_root_id(${"old"}::uuid) as root`)).toEqual([
    { root: "new" },
  ]);
  expect(
    await db.execute(sql`select id from client_profile
    where id in (select client_identity_ids(${"middle"}::uuid)) order by id`),
  ).toEqual([{ id: "middle" }, { id: "new" }, { id: "old" }]);
  storage.db.exec("update client_profile set merged_into_id = 'old' where id = 'new'");
  await expect(db.execute(sql`select client_root_id(${"old"}::uuid) as root`)).rejects.toThrow();
});

test("long Unicode and phone searches keep escaped wildcards literal and normalize client groups", async () => {
  using storage = sqliteStorage();
  storage.db.exec(schemaDDL.join(";\n"));
  const db = createWorkerDb(storage, () => {});
  const name = "ÀÁÂÃÄÅÆÇÈÉÊË".repeat(4) + "%_\\";
  const digits = "1234567890".repeat(6);
  await db
    .insert(clientProfile)
    .values({ name, phone: `(+34) ${digits}`, tags: [" ＦＯＯ ", " Équipe "] });
  const like = `%${name.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
  expect(await db.execute(sql`select name from client_profile where name ilike ${like}`)).toEqual([
    { name },
  ]);
  expect(
    await db.execute(sql`select name from client_profile
    where regexp_replace(phone, '[^0-9]', '', 'g') like ${`%${digits}%`}`),
  ).toEqual([{ name }]);
  expect(
    await db.execute(sql`select lower(btrim(normalize(client_tag.name, NFKC))) as label from client_profile
    cross join lateral unnest(client_profile.tags) as client_tag(name) order by label`),
  ).toEqual([{ label: "foo" }, { label: "équipe" }]);
});

test("nested inventory and gift filters fold non-Latin names and preserve nulls", async () => {
  using storage = sqliteStorage();
  storage.db.exec(schemaDDL.join(";\n"));
  const db = createWorkerDb(storage, () => {});
  await db.insert(clientProfile).values({ name: "  Жанна  ", email: "ЖАННА@example.invalid" });
  expect(
    await db.execute(sql`
    select cp.name from client_profile cp
    where exists (select 1 from client_profile entry where lower(entry.name) = lower(${"  ЖАННА  "})
      and lower(btrim(entry.name)) = lower(trim(cp.name)))
      and lower(${"жанна@example.invalid"}) = (select lower(c.email) from client_profile c where c.id = cp.id)
  `),
  ).toEqual([{ name: "  Жанна  " }]);
  expect(
    await db.execute(sql`select lower(trim(${" "})) as blank, lower(${null}) as missing`),
  ).toEqual([{ blank: "", missing: null }]);
  for (const name of ["İstanbul", "ΟΣ"]) {
    expect(
      await db.execute(sql`select label from (select ${name} as label)
      where label ilike ${`%${name}%`}`),
    ).toEqual([{ label: name }]);
  }
});

test("a restored Bun JSONB column reads like a PostgreSQL document without rewriting the row", async () => {
  using storage = sqliteStorage();
  storage.db.exec("create table email_delivery(settings text)");
  const db = createWorkerDb(storage, () => {});
  const settings = { provider: "resend", fromName: "Salón", fromEmail: "mail@example.com" };
  const direct = JSON.stringify(settings);
  const encoded = JSON.stringify(direct);
  storage.db.run("insert into email_delivery values (?), (?)", [direct, encoded]);
  expect(await db.select({ settings: emailDelivery.settings }).from(emailDelivery)).toEqual([
    { settings },
    { settings },
  ]);
  expect(storage.db.query("select settings from email_delivery").values()).toEqual([
    [direct],
    [encoded],
  ]);
});

test("online offers accept legacy encoded JSON and require JSON booleans", async () => {
  using storage = sqliteStorage();
  storage.db.exec("create table promotion(id integer primary key, terms text)");
  const db = createWorkerDb(storage, () => {});
  const terms = { active: true, showOnline: true };
  for (const data of [
    terms,
    JSON.stringify(terms),
    { ...terms, active: 1 },
    { ...terms, showOnline: false },
    "invalid",
  ]) {
    await db.execute(sql`insert into promotion(terms) values (${JSON.stringify(data)})`);
  }
  expect(
    await db.execute(sql`select id from promotion where
    (case when jsonb_typeof(terms) = 'string' and pg_input_is_valid(terms #>> '{}', 'jsonb')
      then (terms #>> '{}')::jsonb else terms end) @> '{"active":true,"showOnline":true}'::jsonb
    order by id`),
  ).toEqual([{ id: 1 }, { id: 2 }]);
});

test("checkout ranges accept equivalent UTC and offset bounds and exclude the upper edge", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table checkout(created_at text);
    insert into checkout values ('2026-03-16T08:00:00.500000Z'), ('2026-03-16T08:01:00.000000Z');
  `);
  const db = createWorkerDb(storage, () => {});
  const checkouts = (from: string, to: string) =>
    db.execute(sql`select created_at as instant from checkout
      where created_at >= ${from}::timestamptz and created_at < ${to}::timestamptz`);
  const expected = [{ instant: "2026-03-16T08:00:00.500000Z" }];
  expect(await checkouts("2026-03-16T08:00:00Z", "2026-03-16T08:01:00Z")).toEqual(expected);
  expect(await checkouts("2026-03-16T09:00:00+01:00", "2026-03-16T09:01:00+01:00")).toEqual(
    expected,
  );
  expect(await checkouts("2026-03-16T07:59:59Z", "2026-03-16T08:00:00Z")).toEqual([]);
  expect(await checkouts("2026-03-16T08:00:00.5000009Z", "2026-03-16T08:01:00Z")).toEqual([]);
  expect(await checkouts("2026-03-16T08:00:00.5000000000Z", "2026-03-16T08:01:00Z")).toEqual(
    expected,
  );
  expect(await checkouts("-infinity", "infinity")).toHaveLength(2);
  expect(await db.execute(sql`select '2026-03-16T09:00:00+01:00'::timestamptz as instant`)).toEqual(
    [{ instant: "2026-03-16T08:00:00.000000Z" }],
  );
});

test.each([
  ["2026-03-16T08:00:00.5000005Z", "2026-03-16T08:00:00.500000Z"],
  ["2026-03-16T08:00:00.5000015Z", "2026-03-16T08:00:00.500002Z"],
  ["2026-03-16T08:00:00.0001255Z", "2026-03-16T08:00:00.000125Z"],
  ["2026-03-16T08:00:00.0001265Z", "2026-03-16T08:00:00.000127Z"],
  ["2026-03-16T08:00:00.5000005000001Z", "2026-03-16T08:00:00.500001Z"],
  ["2026-04-01T01:59:59.9999995+02:00", "2026-04-01T00:00:00.000000Z"],
  ["1969-12-31T23:59:59.9999985Z", "1969-12-31T23:59:59.999998Z"],
])("fractional seconds in %s round like PostgreSQL 18", async (input, instant) => {
  using storage = sqliteStorage();
  const db = createWorkerDb(storage, () => {});
  expect(await db.execute(sql`select ${input}::timestamptz as instant`)).toEqual([{ instant }]);
});

test("payment boundaries preserve the first microseconds of a Madrid month", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table checkout_payment(updated_at text);
    insert into checkout_payment values ('2026-03-31T22:00:00.000900Z');
  `);
  const db = createWorkerDb(storage, () => {});
  const start = "2026-03-31T22:00:00.000Z";
  const end = "2026-04-01T00:00:00.000901+02:00";
  expect(
    await db.execute(sql`select ${start} as plain, ${end}::timestamptz as instant
    from checkout_payment where updated_at >= ${start}::timestamptz and updated_at < ${end}::timestamptz`),
  ).toEqual([{ plain: start, instant: "2026-03-31T22:00:00.000901Z" }]);
});

test("reminders with imported microseconds become due only after the millisecond boundary", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table reminder(id text, scheduled_for text);
    insert into reminder values ('later', '2026-03-30T00:15:00.012900Z');
  `);
  const db = createWorkerDb(storage, () => {});
  const now = new Date("2026-03-30T00:15:00.012Z");
  await db.execute(sql`insert into reminder values ('now', ${now})`);
  const due = (at: Date) =>
    db
      .select({ id: reminder.id })
      .from(reminder)
      .where(lte(reminder.scheduledFor, at))
      .orderBy(reminder.scheduledFor);
  expect(await due(now)).toEqual([{ id: "now" }]);
  expect(await due(new Date(+now + 1))).toEqual([{ id: "now" }, { id: "later" }]);
});

test("elapsed time and intervals retain microseconds across midnight", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table staff_time_entry(started_at text, ended_at text);
    insert into staff_time_entry values ('2026-03-31T23:59:00.001000Z', '2026-04-01T00:00:00.000900Z');
  `);
  const db = createWorkerDb(storage, () => {});
  expect(
    await db.execute(sql`select
    floor(extract(epoch from ended_at - started_at) / 60) as minutes,
    ended_at - interval '1 second' as shifted,
    ended_at + make_interval(days => ${1}) as tomorrow
    from staff_time_entry`),
  ).toEqual([
    {
      minutes: 0,
      shifted: "2026-03-31T23:59:59.000900Z",
      tomorrow: "2026-04-02T00:00:00.000900Z",
    },
  ]);
});

test("UUID arrays canonicalize only UUID elements and match scalar UUIDs", async () => {
  using storage = sqliteStorage();
  storage.db.exec(
    "create table waitlist_entry(service_ids text, service_names text, updated_at text)",
  );
  const db = createWorkerDb(storage, () => {});
  const id = "bbbbbbbb-1111-4333-8eee-ffffffffffab";
  const name = id.toUpperCase();
  await db.execute(sql`insert into waitlist_entry default values`);
  const { serviceIds, serviceNames } = waitlistEntry;
  expect(
    await db
      .update(waitlistEntry)
      .set({ serviceIds: [name], serviceNames: [name] })
      .returning({ serviceIds, serviceNames }),
  ).toEqual([{ serviceIds: [id], serviceNames: [name] }]);
  expect(
    await db.execute(sql`select count(*) as n from waitlist_entry where ${id} = any(service_ids)`),
  ).toEqual([{ n: 1 }]);
  expect(
    await db.execute(sql`select ${id} = any(${[name]}::uuid[]) as found,
    array[${name}]::uuid[] as ids, array[${name}]::text[] as names`),
  ).toEqual([{ found: 1, ids: JSON.stringify([id]), names: JSON.stringify([name]) }]);
  expect(
    await db.execute(sql`select ${id} = any(array[${name}]::uuid[]) as found,
      ${[name]}::uuid[] as ids, ${`{${name}}`}::uuid[] as literal`),
  ).toEqual([{ found: 1, ids: JSON.stringify([id]), literal: JSON.stringify([id]) }]);
});

test("reward lots spend expiring points first and respect explicit NULL ordering", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table loyalty_lot(id text, expires_at text, created_at text);
    insert into loyalty_lot values ('permanent', null, '1'), ('expires', '2026-04-01', '2');
  `);
  const db = createWorkerDb(storage, () => {});
  const { id, expiresAt, createdAt } = loyaltyLot;
  const first = (order: ReturnType<typeof asc>) =>
    db.select({ id }).from(loyaltyLot).orderBy(order, asc(createdAt), asc(id)).limit(1);
  expect(await first(asc(expiresAt))).toEqual([{ id: "expires" }]);
  expect(await first(desc(expiresAt))).toEqual([{ id: "permanent" }]);
  expect(await first(sql`${expiresAt} desc nulls last`)).toEqual([{ id: "expires" }]);
  expect(await first(sql`${expiresAt} nulls first`)).toEqual([{ id: "permanent" }]);
  expect(
    await db.execute(sql`select id from (
      select id, row_number() over (order by coalesce(expires_at, null) desc, id) as rank
      from loyalty_lot
    ) order by rank limit 1`),
  ).toEqual([{ id: "permanent" }]);
});

test("calendar dates use each row's IANA offset, including a daylight saving transition", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table appointment(starts_at text, ends_at text);
    insert into appointment values
      ('2026-03-29T00:30:00.000Z', '2026-03-29T01:00:00.000Z'),
      ('2026-03-29T01:30:00.000Z', '2026-03-29T02:00:00.000Z');
  `);
  const db = createWorkerDb(storage, () => {});
  const zone = "Europe/Madrid";
  expect(
    await db.execute(sql`select to_char(a.starts_at at time zone ${zone}, 'HH24:00') as hour
    from appointment a order by a.starts_at`),
  ).toEqual([{ hour: "01:00" }, { hour: "03:00" }]);
  await db.execute(sql`update appointment a set starts_at = a.starts_at - interval '14 days'`);
  expect(await db.execute(sql`select min(starts_at) as first from appointment`)).toEqual([
    { first: "2026-03-15T00:30:00.000000Z" },
  ]);
});

test("cursor keys sort mixed millisecond and imported microsecond timestamps without replaying ties", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table appointment(id text, starts_at text);
    insert into appointment values
      ('a', '2026-03-29T00:30:00.123Z'), ('b', '2026-03-29T00:30:00.123000Z'),
      ('c', '2026-03-29T00:30:00.123001Z'), ('d', '2026-03-29T00:30:00.123999Z');
  `);
  const db = createWorkerDb(storage, () => {});
  const page = (key: string, id: string) =>
    db.execute(sql`
    select a.id, to_char(a.starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "startsAt"
    from appointment a where (a.starts_at, a.id) < (${key}::timestamptz, ${id}::uuid)
    order by a.starts_at desc, a.id desc limit 2`);
  expect(await page("2026-03-29T00:30:00.124Z", "z")).toEqual([
    { id: "d", startsAt: "2026-03-29T00:30:00.123999Z" },
    { id: "c", startsAt: "2026-03-29T00:30:00.123001Z" },
  ]);
  expect(await page("2026-03-29T00:30:00.123001Z", "c")).toEqual([
    { id: "b", startsAt: "2026-03-29T00:30:00.123000Z" },
    { id: "a", startsAt: "2026-03-29T00:30:00.123000Z" },
  ]);
  expect(await page("2026-03-29T00:30:00.123000Z", "b")).toEqual([
    { id: "a", startsAt: "2026-03-29T00:30:00.123000Z" },
  ]);
});

test("valuation returns exact decimal text beyond JavaScript and SQLite integer limits", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table retail_product(stock_on_hand integer, cost_cents integer);
    insert into retail_product values (18, null), (0, 1000);
  `);
  const db = createWorkerDb(storage, () => {});
  const value = () =>
    db.execute(
      sql`select coalesce(sum(stock_on_hand::numeric * cost_cents), 0)::text as valuation from retail_product`,
    );
  expect(await value()).toEqual([{ valuation: "0" }]);
  for (let i = 0; i < 42; i++)
    storage.sql.exec("insert into retail_product values (999999999,999999999)");
  expect(await value()).toEqual([{ valuation: "41999999916000000042" }]);
});

test("stamp reviews hash ordered rows and batch voids roll back if one event conflicts", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table stamp_card(id text primary key, version integer, card_state text, voided_at text, updated_at text);
    create table stamp_card_event(source text primary key, card_id text, request_hash text);
    insert into stamp_card values ('b',3,'expired',null,null), ('a',1,'active',null,null);
    insert into stamp_card_event values ('old:b','b','existing');
  `);
  const db = createWorkerDb(storage, () => {});
  const [review] = await db
    .select({
      fingerprint: sql<string>`encode(sha256(convert_to(coalesce(string_agg(
      concat("id", ':', "version", ':', "card_state"), ',' order by "id"
    ), ''), 'UTF8')), 'hex')`,
      count: sql<number>`count(*)`,
    })
    .from(sql`"stamp_card"`);
  expect(review).toEqual({
    count: 2,
    fingerprint: new Bun.CryptoHasher("sha256").update("a:1:active,b:3:expired").digest("hex"),
  });
  const now = "2026-03-29T00:30:00.123Z";
  const batch = (prefix: string) =>
    db.execute(sql`
    with changed as (
      update "stamp_card" set voided_at = ${now}, updated_at = ${now}, version = version + 1
      where id in ((select id from stamp_card where voided_at is null)) returning id
    ), recorded as (
      insert into "stamp_card_event" (source, card_id, request_hash)
      select ${prefix} || id::text, id, ${"reviewed"} from changed returning card_id
    ) select count(*)::int as total from recorded`);
  await expect(batch("old:")).rejects.toThrow();
  expect(
    await db.execute(sql`select count(*) as n from stamp_card where voided_at is null`),
  ).toEqual([{ n: 2 }]);
  expect(await db.execute(sql`select count(*) as n from stamp_card_event`)).toEqual([{ n: 1 }]);
  expect(await batch("new:")).toEqual([{ total: 2 }]);
  expect(
    await db.execute(
      sql`select distinct voided_at as voided, updated_at as updated from stamp_card`,
    ),
  ).toEqual([{ voided: "2026-03-29T00:30:00.123000Z", updated: "2026-03-29T00:30:00.123000Z" }]);
  expect(await db.execute(sql`select count(*) as n from stamp_card_event`)).toEqual([{ n: 3 }]);
});

test("fractional stock and nullable lease deadlines retain PostgreSQL semantics", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table usage(quantity text, reversed_at text);
    create table reminder(locked_until text);
    insert into reminder values (null);
  `);
  const db = createWorkerDb(storage, () => {});
  for (let i = 0; i < 10; i++) storage.sql.exec("insert into usage values ('0.1', null)");
  expect(
    await db.execute(
      sql`select floor(sum(case when reversed_at is null then mod(quantity, 1) else 0 end)) as units from usage`,
    ),
  ).toEqual([{ units: 1 }]);
  const until = "2026-03-29T00:30:00.123Z";
  expect(
    await db.execute(
      sql`select greatest(locked_until, ${until}::timestamptz) as end from reminder`,
    ),
  ).toEqual([{ end: "2026-03-29T00:30:00.123000Z" }]);
});
