import { expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { pgErrorCode } from "../../../../packages/db/src/errors";
import {
  auditLog,
  clientBodyMark,
  clientProfile,
  purchaseOrder,
  staffPortrait,
  stockTake,
  timeOff,
  user,
  workingHours,
} from "../../../../packages/db/src/schema";
import { sqliteStorage } from "./fixture.test-support";
import { createWorkerDb } from "./index";

const created = "2026-03-30T00:15:00.012Z";
const tables = `
  create table "user" (
    id text primary key, name text not null, email text not null unique,
    email_verified integer default 0, image text, role text default 'client',
    created_at text default '${created}', updated_at text default '${created}',
    _nileo_xmin integer default 1
  );
  create table client_profile (
    id text primary key, name text not null, phone text, email text, notes text,
    contact_details text default '{}', details_version integer default 1,
    tags text default '[]', booking_access text default 'normal', booking_access_reason text,
    controls_version integer default 1, locale text, user_id text references "user"(id),
    merged_into_id text, deleted_at text,
    created_at text default '${created}', updated_at text default '${created}'
  );
  create table working_hours (
    id text primary key, staff_id text, weekday integer check(weekday between 0 and 6),
    start_time text, end_time text, created_at text default '${created}',
    updated_at text default '${created}', deleted_at text
  );
  create table staff_portrait (staff_id text primary key, version text, image blob, published integer);
  create table audit_log (id text primary key, action text, entity text, metadata text, created_at text);
`;
const alice = { id: "alice", email: "alice@example.test", name: "Alice" };

test("Drizzle round trips mixed defaults, arrays, JSON, UUID, UTC dates and byte views", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  const tags = ["one,two", "café", "a\\b", 'say "hi"', "", "line\nbreak"];
  const contactDetails = { birthday: { month: 1, day: 1 } };
  const [a, b] = await db
    .insert(clientProfile)
    .values([
      { name: "Test", tags, contactDetails, createdAt: new Date(created) },
      { name: "Other", email: "other@example.test" },
    ])
    .returning();
  expect(a).toMatchObject({ name: "Test", tags, contactDetails, createdAt: new Date(created) });
  expect(
    storage.sql.exec("select created_at from client_profile where name = 'Test'").raw(),
  ).toEqual([["2026-03-30T00:15:00.012000Z"]]);
  expect(b).toMatchObject({ tags: [], contactDetails: {}, detailsVersion: 1 });
  expect(a!.id).toMatch(/^[a-f0-9-]{14}7/);
  const [updated] = await db
    .update(clientProfile)
    .set({ tags: ["updated"] })
    .where(eq(clientProfile.id, a!.id.toUpperCase()))
    .returning();
  expect(updated?.tags).toEqual(["updated"]);
  expect(updated?.updatedAt).toBeInstanceOf(Date);
  const [hours] = await db
    .insert(workingHours)
    .values({
      staffId: a!.id,
      weekday: 4,
      startTime: "08:00",
      endTime: "16:30",
    })
    .returning();
  expect(hours).toMatchObject({ startTime: "08:00:00", endTime: "16:30:00" });
  const image = new Uint8Array([1, 0, 255, 2]).subarray(1, 3);
  const [portrait] = await db
    .insert(staffPortrait)
    .values({
      staffId: a!.id,
      version: a!.id,
      image,
      published: false,
    })
    .returning();
  expect(portrait).toMatchObject({ image: new Uint8Array([0, 255]), published: false });
});

test.each(["\0", "\ud800", "\udfff"])(
  "PostgreSQL-incompatible text cannot enter a row, array or JSON document (%j)",
  async (invalid) => {
    using storage = sqliteStorage();
    storage.db.exec(tables);
    const db = createWorkerDb(storage, () => {});
    const secret = "private-value" + invalid;
    const audit = { action: "write", entity: "client" };
    const json = JSON.stringify({ nested: [{ [secret]: true }] });
    const duplicate = `{"name":${JSON.stringify(secret)},"name":"ok"}`;
    const writes = [
      db.insert(clientProfile).values([{ name: "valid" }, { name: secret }]),
      db.insert(clientProfile).values({ name: "test", tags: ["first", secret] }),
      db.insert(clientProfile).values({ name: "test", contactDetails: { address: secret } }),
      db.insert(auditLog).values({ ...audit, metadata: { nested: [secret] } }),
      db.insert(auditLog).values({ ...audit, metadata: { [secret]: "value" } }),
      db.execute(sql`insert into audit_log(entity) values (${secret})`),
      db.execute(sql`insert into audit_log(metadata) values (${json}::jsonb)`),
      db.execute(sql`insert into audit_log(metadata) values (${json}::text::jsonb)`),
      db.execute(sql`insert into audit_log(metadata) values ((${json}::text)::jsonb)`),
      db.execute(sql`insert into audit_log(metadata) values (cast(${json} as jsonb))`),
      db.execute(sql`insert into audit_log(metadata) values (${duplicate}::jsonb)`),
    ];
    for (const write of writes) {
      const error = await write.catch((cause: unknown) => cause);
      expect(pgErrorCode(error)).toBe("22021");
      expect(String(error)).not.toContain("private-value");
      expect(JSON.stringify(error)).not.toContain("private-value");
    }
    expect(await db.$count(clientProfile)).toBe(0);
    expect(await db.$count(auditLog)).toBe(0);
  },
);

test("escaped JSON in a raw update cannot commit part of a transaction", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  const error = await db
    .transaction(async (tx) => {
      await tx.insert(clientProfile).values({ name: "test" });
      await tx.execute(
        sql`update client_profile set contact_details = '{"address":"\\uD800"}'::jsonb`,
      );
    })
    .catch(pgErrorCode);
  expect(error).toBe("22021");
  expect(await db.$count(clientProfile)).toBe(0);
});

test("valid surrogate pairs and literal backslash escapes round trip unchanged", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  const name = "Salón \ud83d\udc87 \\u0000 \\ud800";
  const profile = { name, tags: [name], contactDetails: { address: name } };
  const [row] = await db.insert(clientProfile).values(profile).returning();
  expect(row).toMatchObject(profile);
  const metadata = { [name]: ["\\u0000", name] };
  const [audit] = await db
    .insert(auditLog)
    .values({ action: "write", entity: "client", metadata })
    .returning({ metadata: auditLog.metadata });
  expect(audit?.metadata).toEqual(metadata);
  const json = '{"name":"\\uD83D\\uDC87","note":"\\\\u0000"}';
  expect(await db.execute(sql`select ${json}::text::jsonb as payload`)).toEqual([
    { payload: { name: "\ud83d\udc87", note: "\\u0000" } },
  ]);
  expect(await db.execute(sql`select cast(${json} as jsonb) as payload`)).toEqual([
    { payload: { name: "\ud83d\udc87", note: "\\u0000" } },
  ]);
  expect(await db.execute(sql`select cast('{"name":"L''Hôpital"}' as jsonb) as payload`)).toEqual([
    { payload: { name: "L'Hôpital" } },
  ]);
  const note = '{"text":"\\u0000"}';
  expect(await db.execute(sql`select ${note} as note, '$1::jsonb' as label`)).toEqual([
    { note, label: "$1::jsonb" },
  ]);
});

test("positional join rows preserve duplicate names, null joins, placeholders and upserts", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  await db.insert(user).values(alice);
  const query = db
    .select({ account: user, profile: clientProfile })
    .from(user)
    .leftJoin(clientProfile, eq(clientProfile.userId, user.id))
    .where(eq(user.id, sql.placeholder("id")))
    .prepare("account");
  expect(await query.execute({ id: "alice" })).toEqual([
    { account: expect.objectContaining({ ...alice, emailVerified: false }), profile: null },
  ]);
  await db.insert(clientProfile).values({ name: "Client", userId: "alice" });
  await db
    .insert(user)
    .values(alice)
    .onConflictDoUpdate({ target: user.id, set: { emailVerified: true } });
  const [row] = await query.execute({ id: "alice" });
  expect(row?.account).toMatchObject({ ...alice, emailVerified: true });
  expect(row?.profile?.name).toBe("Client");
  expect(await db.$count(user)).toBe(1);
  const [removed] = await db
    .delete(clientProfile)
    .where(eq(clientProfile.userId, "alice"))
    .returning();
  expect(removed?.name).toBe("Client");
});

test("raw rows preserve aliases, comments, literal dollar signs and numbered parameters", async () => {
  using storage = sqliteStorage();
  const db = createWorkerDb(storage, () => {});
  const rows = await db.execute(sql`select 'now() $1; ::int' as "value", ${12} as "other",
    ${new Date(created)} as created_at -- ignore $2
  `);
  expect(rows).toEqual([{ value: "now() $1; ::int", other: 12, created_at: new Date(created) }]);
  await expect(db.execute(sql`select 1; select 2`)).rejects.toThrow();
  await expect(db.execute(sql`select pg_sleep(1)`)).rejects.toThrow();
  await expect(db.execute(sql`select ${Number.MAX_SAFE_INTEGER + 1}`)).rejects.toThrow(
    "Unsafe SQLite integer",
  );
  expect(await db.execute(sql`select ${"2026-03-30T00:15:00.012345Z"} as created_at`)).toEqual([
    { created_at: new Date(created) },
  ]);
});

test("dates, instants and real coordinates stay representable during a return to PostgreSQL", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table stock_take(counted_on text, updated_at text);
    create table time_off(starts_at text, updated_at text);
    create table client_body_mark(x real, updated_at text);
    insert into stock_take(counted_on) values ('2026-01-01');
    insert into time_off(starts_at) values ('2026-01-01T00:00:00.000000Z');
    insert into client_body_mark(x) values (0.25);
  `);
  const db = createWorkerDb(storage, () => {});
  for (const invalid of ["0000-01-01", "2026-02-29", "1900-02-29"]) {
    const error = await db
      .update(stockTake)
      .set({ countedOn: invalid })
      .catch((e: unknown) => e);
    expect(pgErrorCode(error)).toBe("22008");
  }
  for (const invalid of [
    "0000-01-01T00:00:00Z",
    "0001-01-01T00:01:00+01:00",
    "9999-12-31T23:59:59-01:00",
  ]) {
    const error = await db
      .update(timeOff)
      .set({ startsAt: new Date(invalid) })
      .catch((e: unknown) => e);
    expect(pgErrorCode(error)).toBe("22008");
  }
  const beyond = "9999-12-31T23:59:59.9999999Z";
  const error = await db.execute(sql`select ${beyond}::timestamptz`).catch((e: unknown) => e);
  expect(pgErrorCode(error)).toBe("22008");
  for (const invalid of [1.2e-50, -1.2e-50, 1e40]) {
    const error = await db
      .update(clientBodyMark)
      .set({ x: invalid })
      .catch((e: unknown) => e);
    expect(pgErrorCode(error)).toBe("22003");
  }
  expect(storage.db.query("select counted_on from stock_take").values()).toEqual([["2026-01-01"]]);
  expect(storage.db.query("select starts_at from time_off").values()).toEqual([
    ["2026-01-01T00:00:00.000000Z"],
  ]);
  expect(storage.db.query("select x from client_body_mark").values()).toEqual([[0.25]]);
  for (const countedOn of ["0001-01-01", "2000-02-29", "9999-12-31"])
    await db.update(stockTake).set({ countedOn });
  for (const x of [0, -0.5, 1e-45]) await db.update(clientBodyMark).set({ x });
});

test("driver errors retain SQLSTATE without leaking bindings or the failed query", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  await db.insert(user).values(alice);
  const secret = "private data must stay bound";
  const failure = await db
    .insert(user)
    .values({ ...alice, name: secret })
    .catch((error: unknown) => error);
  expect(pgErrorCode(failure)).toBe("23505");
  expect(String(failure)).not.toContain(secret);
  expect(JSON.stringify(failure)).not.toContain(secret);
  expect(failure).not.toHaveProperty("query");
  expect(failure).not.toHaveProperty("params");
  const invalidDate = await db
    .execute(sql`select ${secret}::timestamptz`)
    .catch((error: unknown) => error);
  expect(invalidDate).toBeInstanceOf(RangeError);
  expect(String(invalidDate)).not.toContain(secret);
});

test("transaction-stable defaults link audit and receipt times across statements and savepoints", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  await db.transaction(async (tx) => {
    const [account] = await tx.insert(user).values(alice).returning();
    await Bun.sleep(5);
    const [profile] = await tx.transaction(async (inner) =>
      inner.insert(clientProfile).values({ name: "Client" }).returning(),
    );
    const [clock] = await tx.execute(sql`select now() as created_at`);
    expect(profile?.createdAt).toEqual(account?.createdAt);
    expect(clock?.created_at).toEqual(account?.createdAt);
    const [times] = await tx.execute(sql`select created_at as stored, now() as current_time_utc,
      clock_timestamp() as wall, now() + interval '1 day' as tomorrow from "user"`);
    const precise = expect.stringMatching(/\.\d{6}Z$/);
    expect(times).toEqual({
      stored: precise,
      current_time_utc: precise,
      wall: precise,
      tomorrow: precise,
    });
  });
});

test("transaction settings, constraint flush and outer validation share the same rollback boundary", async () => {
  using storage = sqliteStorage();
  storage.db.exec("create table marker(name text, value text)");
  const db = createWorkerDb(
    storage,
    (connection) => {
      expect(connection).toBe(storage.sql);
      expect(connection.exec("select * from marker").raw()).toEqual([
        ["sob.mutation_id", "m1"],
        ["all", "flushed"],
      ]);
      throw new Error("invalid at commit");
    },
    {
      setTransactionSetting(sql, key, value) {
        sql.exec("insert into marker values (?,?)", key, value);
      },
      flushConstraints(sql, name) {
        sql.exec("insert into marker values (?, 'flushed')", name);
      },
    },
  );
  await expect(
    db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('sob.mutation_id', ${"m1"}, true)`);
      await tx.execute(sql`set constraints all immediate`);
    }),
  ).rejects.toThrow("invalid at commit");
  expect(await db.execute(sql`select * from marker`)).toEqual([]);
  await expect(db.execute(sql`set constraints all immediate`)).rejects.toThrow();
});

test("failed statements poison a transaction and unrecognized writable CTEs fail closed", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  await expect(
    db.transaction(async (tx) => {
      await tx.insert(user).values(alice);
      await tx
        .insert(user)
        .values(alice)
        .catch(() => undefined);
    }),
  ).rejects.toThrow();
  expect(await db.$count(user)).toBe(0);
  await expect(
    db.transaction(
      async (tx) => {
        await tx.execute(sql`with x(id) as (select 'a') update "user" as u set name = 'forbidden'`);
      },
      { accessMode: "read only" },
    ),
  ).rejects.toThrow("writable CTE");
  expect(
    await db.execute(sql`with x as materialized (select 'update a set' as note) select * from x`),
  ).toEqual([{ note: "update a set" }]);
});

test("standalone writes and outer transactions validate before commit, savepoints roll back independently", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, (connection) => {
    const count = connection
      .exec(`select count(*) from "user" where name = 'invalid'`)
      .raw()[0]?.[0];
    if (count) throw Object.assign(new Error("conflict"), { code: "23P01" });
  });
  const rejected = await db
    .insert(user)
    .values({ ...alice, name: "invalid" })
    .catch(pgErrorCode);
  expect(rejected).toBe("23P01");
  expect(await db.select().from(user)).toEqual([]);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"key"}, 0))`);
    expect(await tx.execute(sql`select pg_try_advisory_xact_lock(${42}) as locked`)).toEqual([
      { locked: true },
    ]);
    await tx.insert(user).values(alice);
    await expect(
      tx.transaction(async (inner) => {
        await inner.update(user).set({ name: "invalid" });
        inner.rollback();
      }),
    ).rejects.toThrow();
    const [row] = await tx.select().from(user).for("update", { of: user, skipLocked: true });
    expect(row?.name).toBe("Alice");
  });
  await expect(
    db.transaction(async (tx) => {
      await tx.transaction(async (inner) => {
        await inner.update(user).set({ name: "invalid" });
      });
    }),
  ).rejects.toThrow("conflict");
  expect((await db.select().from(user))[0]?.name).toBe("Alice");
  await expect(
    db.transaction(
      async (tx) => {
        await tx.delete(user);
      },
      { accessMode: "read only", isolationLevel: "repeatable read" },
    ),
  ).rejects.toThrow();
  expect(await db.$count(user)).toBe(1);
  await expect(
    db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"key"}, 0))`),
  ).rejects.toThrow();
});

test("SQLite errors surface the domain SQLSTATE and a failed multi-row write leaves no partial rows", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  expect(
    await db
      .insert(user)
      .values([alice, { ...alice, id: "other" }])
      .catch(pgErrorCode),
  ).toBe("23505");
  expect(await db.select().from(user)).toEqual([]);
  expect(
    await db.insert(clientProfile).values({ name: "x", userId: "missing" }).catch(pgErrorCode),
  ).toBe("23503");
  expect(
    await db
      .insert(workingHours)
      .values({ staffId: "s", weekday: 7, startTime: "00:00", endTime: "00:10" })
      .catch(pgErrorCode),
  ).toBe("23514");
  storage.db.exec(
    `create trigger blocked before insert on "user" begin select raise(abort,'23P01 appointment_no_overlap'); end`,
  );
  expect(await db.insert(user).values(alice).catch(pgErrorCode)).toBe("23P01");
});

test("large writes and IN lists preserve global order and limits within 100 bindings", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  const users = Array.from({ length: 130 }, (_, i) => ({
    id: String(i),
    name: "test",
    email: `u${i}@example.test`,
  }));
  const rows = await db.insert(user).values(users).returning({ id: user.id });
  expect(rows.map((item) => item.id)).toEqual(users.map((item) => item.id));
  const result = await db
    .select({ id: user.id })
    .from(user)
    .where(
      inArray(
        user.id,
        users.map((entry) => entry.id),
      ),
    )
    .orderBy(user.id)
    .limit(2)
    .offset(2);
  expect(result).toEqual([{ id: "10" }, { id: "100" }]);
});

test("inventory counters honor restored rows, stale reviews, advances and rollback", async () => {
  using storage = sqliteStorage();
  storage.db.exec(`
    create table _nileo_sequence(name text primary key, value integer not null);
    create table purchase_order(id text primary key, number integer not null unique, supplier_id text, supplier_name text, created_at text, updated_at text);
    insert into purchase_order (id, number) values ('imported', 9);
  `);
  const db = createWorkerDb(storage, () => {});
  const status = () =>
    db.execute(
      sql`select next_number as "nextNumber", last_issued_number as "lastIssuedNumber" from public.inventory_numbering_status(${"orders"}::text)`,
    );
  const advance = (expected: number) =>
    sql`select previous_number as "previousNumber", next_number as "nextNumber", last_issued_number as "lastIssuedNumber", changed from public.inventory_numbering_advance( ${"orders"}::text, ${expected}::integer, ${20}::integer )`;
  expect(await status()).toEqual([{ nextNumber: 10, lastIssuedNumber: 9 }]);
  await expect(
    db.transaction(async (tx) => {
      await tx.execute(advance(10));
      tx.rollback();
    }),
  ).rejects.toThrow();
  expect(await status()).toEqual([{ nextNumber: 10, lastIssuedNumber: 9 }]);
  expect(await db.execute(advance(10))).toEqual([
    { previousNumber: 10, nextNumber: 20, lastIssuedNumber: 9, changed: true },
  ]);
  expect(await db.execute(advance(10)).catch(pgErrorCode)).toBe("PT409");
  const order = { supplierId: "s", supplierName: "Supplier" };
  expect(
    await db.insert(purchaseOrder).values([order, order]).returning({ n: purchaseOrder.number }),
  ).toEqual([{ n: 20 }, { n: 21 }]);
  expect(await status()).toEqual([{ nextNumber: 22, lastIssuedNumber: 21 }]);
});

test("joined booking identities check the user revision as text", async () => {
  using storage = sqliteStorage();
  storage.db.exec(tables);
  const db = createWorkerDb(storage, () => {});
  await db.insert(user).values(alice);
  await db.insert(clientProfile).values({ name: alice.name, userId: alice.id });
  const revision = sql<string>`"user".xmin::text`;
  const matching = (value: string) =>
    db
      .select({ revision })
      .from(user)
      .innerJoin(clientProfile, eq(clientProfile.userId, user.id))
      .where(eq(revision, value));
  expect(await matching("1")).toEqual([{ revision: "1" }]);
  expect(await matching("2")).toEqual([]);
});
