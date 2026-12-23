import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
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
  storage.db.exec("create table client_profile(name text, phone text, tags text)");
  const db = createWorkerDb(storage, () => {});
  const name = "ÀÁÂÃÄÅÆÇÈÉÊË".repeat(4) + "%_\\";
  const digits = "1234567890".repeat(6);
  await db.execute(
    sql`insert into client_profile values (${name}, ${`(+34) ${digits}`}, ${JSON.stringify([" ＦＯＯ ", " Équipe "])})`,
  );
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
    { first: "2026-03-15T00:30:00.000Z" },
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
  ).toEqual([{ end: until }]);
});
