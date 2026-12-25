import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { getReleaseMigrationLedger } from "../../../../packages/db/src/migrate";
import { lowerExpression } from "./case-fold";
import { verifyDrizzle } from "./coverage";
import { schemaDigest, sourceLedgerSha256 } from "./generated";
import {
  columnTypes,
  installSchema,
  rebuildNameIndexes,
  schemaDDL,
  schemaVersion,
  type Sql,
} from "./index";

let db: Database;
const sql: Sql = {
  exec(query, ...params) {
    return db.query<Record<string, unknown>, typeof params>(query).all(...params);
  },
};

beforeEach(() => {
  db = new Database(":memory:", { strict: true });
  installSchema(sql);
});

afterEach(() => db.close());

function user() {
  db.run(`INSERT INTO "user" (id, name, email) VALUES ('owner', 'Ana', 'ana@example.test')`);
}

test("the release migrations, Drizzle and installed SQLite schema agree", () => {
  expect(getReleaseMigrationLedger().ledgerSha256).toBe(sourceLedgerSha256);
  expect(createHash("sha256").update(JSON.stringify(schemaDDL)).digest("hex")).toBe(schemaDigest);
  verifyDrizzle(db, columnTypes);
  const fields = db
    .query(
      `SELECT s.name, p.name AS field FROM sqlite_schema s, pragma_table_info(s.name) p
    WHERE s.type='table' AND s.name NOT GLOB '_nileo_*' AND s.name NOT GLOB 'sqlite_*'
      AND p.name NOT GLOB '_nileo_*' ORDER BY s.name, p.cid`,
    )
    .all();
  expect(fields).toEqual(
    Object.entries(columnTypes).flatMap(([name, cols]) =>
      Object.keys(cols).map((field) => ({ name, field })),
    ),
  );
  expect(fields).toHaveLength(1723);
  expect(Object.keys(columnTypes)).toHaveLength(162);
  const patterns = Array.from(
    schemaDDL.join("\n").matchAll(/\bGLOB '([^']*)'/g),
    (m) => m[1] ?? "",
  );
  expect(patterns.filter((pattern) => Buffer.byteLength(pattern) > 50)).toEqual([]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(
    db
      .query(
        "SELECT name FROM sqlite_schema WHERE type='trigger' AND name NOT GLOB '_nileo_fold_*'",
      )
      .all(),
  ).toEqual([]);
  db.run("DROP INDEX reminder_due_idx");
  expect(() => verifyDrizzle(db, columnTypes)).toThrow(/reminder_due_idx/);
});

test("install retries safely and preserves customized built-in methods", () => {
  expect(
    db.query("SELECT builtin, kind, position FROM counter_payment_method ORDER BY position").all(),
  ).toEqual([
    { builtin: "cash", kind: "cash", position: 0 },
    { builtin: "external_card", kind: "card", position: 1 },
  ]);
  db.run("UPDATE counter_payment_method SET enabled=0 WHERE builtin='cash'");
  db.run("DELETE FROM _nileo_schema");
  installSchema(sql);
  installSchema(sql);
  expect(
    db.query("SELECT count(*) AS n, sum(enabled) AS enabled FROM counter_payment_method").get(),
  ).toEqual({ n: 2, enabled: 1 });
  expect(db.query("SELECT version FROM _nileo_schema").all()).toEqual([{ version: schemaVersion }]);
  db.run("UPDATE _nileo_schema SET version=version+1");
  expect(() => installSchema(sql)).toThrow(/Unsupported Nileo schema/);
  db.run("UPDATE _nileo_schema SET version=version-1, digest='different'");
  expect(() => installSchema(sql)).toThrow(/Unsupported Nileo schema/);
});

test("failed bootstrap leaves no completed version and can be retried", () => {
  db.close();
  db = new Database(":memory:", { strict: true });
  const stopped: Sql = {
    exec(query, ...params) {
      if (query.startsWith("CREATE UNIQUE INDEX")) throw new Error("interrupted");
      return sql.exec(query, ...params);
    },
  };
  expect(() => installSchema(stopped)).toThrow("interrupted");
  expect(db.query("SELECT * FROM _nileo_schema").all()).toEqual([]);
  installSchema(sql);
  expect(db.query("SELECT version FROM _nileo_schema").get()).toEqual({ version: schemaVersion });
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("UTC defaults, enum and boolean constraints, foreign key actions and blobs", () => {
  user();
  expect(db.query('SELECT role, email_verified, _nileo_xmin FROM "user"').get()).toEqual({
    role: "client",
    email_verified: 0,
    _nileo_xmin: 1,
  });
  const staff = Bun.randomUUIDv7();
  const insert = db.query(
    "INSERT INTO staff_profile(id, display_name, user_id) VALUES (?, 'Ana', ?) RETURNING *",
  );
  expect(() => insert.get(staff, "missing")).toThrow(/FOREIGN KEY/);
  const row = insert.get(staff, "owner");
  expect(row).toMatchObject({
    active: 1,
    access_preset: "professional",
    capacity_effective_at: "1970-01-01T00:00:00.000000Z",
    created_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}000Z$/),
  });
  expect(() => db.run("UPDATE staff_profile SET active=2")).toThrow(/CHECK/);
  expect(() => db.run("UPDATE staff_profile SET access_preset='other'")).toThrow(/CHECK/);
  expect(() => db.run("UPDATE staff_profile SET updated_at='2025-01-01 10:00:00'")).toThrow(
    /CHECK/,
  );
  const bytes = new Uint8Array([0, 128, 255, 42]);
  sql.exec(
    "INSERT INTO staff_portrait(staff_id,version,image) VALUES (?,?,?)",
    staff,
    Bun.randomUUIDv7(),
    bytes.buffer,
  );
  expect(
    db.query("SELECT typeof(image) AS type, hex(image) AS bytes FROM staff_portrait").get(),
  ).toEqual({ type: "blob", bytes: "0080FF2A" });
  db.run('DELETE FROM "user"');
  expect(db.query("SELECT user_id FROM staff_profile").get()).toEqual({ user_id: null });
  db.run("DELETE FROM staff_profile");
  expect(db.query("SELECT * FROM staff_portrait").all()).toEqual([]);
});

test("only PostgreSQL identity primary keys allocate rowids, without reuse after deletion", () => {
  const change = db.query(
    "INSERT INTO sync_change(entity,row_id,op) VALUES ('staff','key','upsert') RETURNING seq",
  );
  expect(change.get()).toEqual({ seq: 1 });
  db.run("DELETE FROM sync_change");
  expect(change.get()).toEqual({ seq: 2 });
  const service = Bun.randomUUIDv7();
  db.run("INSERT INTO service(id,name,duration_minutes,price_cents) VALUES (?,'Cut',20,2000)", [
    service,
  ]);
  const history = db.query(
    "INSERT INTO service_price_history(service_id,price_cents,price_type,currency) VALUES (?,2000,'fixed','EUR') RETURNING id",
  );
  expect(history.get(service)).toEqual({ id: 1 });
  db.run("DELETE FROM service_price_history");
  expect(history.get(service)).toEqual({ id: 2 });
  expect(() =>
    db.run("INSERT INTO stock_take(id,counted_on) VALUES (?, '2026-02-01')", [Bun.randomUUIDv7()]),
  ).toThrow(/NOT NULL.*number/);
  db.run("INSERT INTO stock_take(id,number,counted_on) VALUES (?, 9, '2026-02-01')", [
    Bun.randomUUIDv7(),
  ]);
  expect(() => db.run("UPDATE stock_take SET counted_on='2026-02-30'")).toThrow(/CHECK/);
  expect(() =>
    db.run("INSERT INTO stock_take(id,number,counted_on) VALUES (?, 9, '2026-02-02')", [
      Bun.randomUUIDv7(),
    ]),
  ).toThrow(/UNIQUE/);
});

test("the SQL-only fiscal tables allow partial payments while enforcing references and state", () => {
  const message = Bun.randomUUIDv7();
  const insert = db.query(
    "INSERT INTO fiscal_b2b(seq,message_id,reference,direction,state,payload) VALUES (?,?,'invoice','out',?,'{}')",
  );
  insert.run(1, message, "invoice");
  insert.run(2, Bun.randomUUIDv7(), "partial");
  insert.run(3, Bun.randomUUIDv7(), "partial");
  expect(() => insert.run(4, Bun.randomUUIDv7(), "invoice")).toThrow(/UNIQUE/);
  expect(() => insert.run(4, Bun.randomUUIDv7(), "other")).toThrow(/fiscal_b2b_state_check/);
  db.run("INSERT INTO fiscal_b2b_receipt(message_id,receipt) VALUES (?, 'received')", [message]);
  const pre = db.query(
    "INSERT INTO fiscal_spfe_pre(id,message_id,action,state) VALUES (?,?,'register','pending')",
  );
  pre.run(Bun.randomUUIDv7(), message);
  expect(() => pre.run(Bun.randomUUIDv7(), message)).toThrow(/UNIQUE/);
  expect(() => pre.run(Bun.randomUUIDv7(), Bun.randomUUIDv7())).toThrow(/FOREIGN KEY/);
});

test("time columns and migration-only shift duration checks enforce their boundaries", () => {
  const staff = Bun.randomUUIDv7();
  db.run("INSERT INTO staff_profile(id, display_name) VALUES (?, 'Ana')", [staff]);
  const shift = db.query(
    "INSERT INTO working_hours(id,staff_id,weekday,start_time,end_time) VALUES (?,?,1,?,'17:30:00')",
  );
  shift.run(Bun.randomUUIDv7(), staff, "08:00:00");
  for (const invalid of ["08:00", "09:67:01", "17:30:00"]) {
    expect(() => shift.run(Bun.randomUUIDv7(), staff, invalid)).toThrow(/CHECK/);
  }
  db.run(
    `INSERT INTO staff_time_entry(id, staff_id, source, started_at, ended_at)
    VALUES (?,?,'web','2026-03-01T08:00:00.000Z','2026-03-02T08:00:00.000Z')`,
    [Bun.randomUUIDv7(), staff],
  );
  expect(() => db.run("UPDATE staff_time_entry SET ended_at='2026-03-02T08:00:00.001Z'")).toThrow(
    /staff_time_entry_span_valid/,
  );
  expect(() =>
    db.run("UPDATE staff_time_entry SET ended_at='2026-03-02T08:00:00.000001Z'"),
  ).toThrow(/staff_time_entry_span_valid/);
  db.run(
    "UPDATE staff_time_entry SET started_at='2026-03-01T08:00:00Z', ended_at='2026-03-01T08:00:00.000001Z'",
  );
  expect(() => db.run("UPDATE staff_time_entry SET started_at='2026-02-29T08:00:00Z'")).toThrow(
    /CHECK/,
  );
});

test("expression indexes partition child and root names and generate UUIDv7", () => {
  const insert = db.query<{ id: string }, [string, string | null]>(
    "INSERT INTO inventory_classification(kind,name,parent_id) VALUES ('category',?,?) RETURNING id",
  );
  const id = insert.get("Retail", null)?.id;
  if (!id) throw new Error("Missing classification id");
  expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(() => insert.get("RETAIL", null)).toThrow(/UNIQUE/);
  insert.get("RETAIL", id);
  expect(() => insert.get("Retail", id)).toThrow(/UNIQUE/);
});

test("Latin name matching and uniqueness agree without rewriting display names", () => {
  const name = "Árbol Ñandú, Çà, Ù, Œ, Ł, İ, ẞ";
  const folded = "árbol ñandú, çà, ù, œ, ł, i, ß";
  const add = db.query("INSERT INTO inventory_classification(kind,name) VALUES ('brand',?)");
  add.run(name);
  expect(() => add.run(folded)).toThrow(/inventory_classification_root_name/);
  const lookup = db.query(`SELECT name FROM inventory_classification
    WHERE kind='brand' AND parent_id IS NULL AND ${lowerExpression("name")} = ${lowerExpression("?")}`);
  expect(lookup.all(folded)).toEqual([{ name }]);
  expect(lookup.all("arbol nandu")).toEqual([]);
});

test("nested name searches preserve PostgreSQL lowercase, empty strings and NULL", () => {
  const fold = db.query(`SELECT ${lowerExpression("?")} AS value`);
  expect(fold.get(null)).toEqual({ value: null });
  expect(fold.get("")).toEqual({ value: "" });
  expect(fold.get("КРЕМ TŌNICO ΣΣ İ 𐐀 🧴")).toEqual({ value: "крем tōnico σσ i 𐐨 🧴" });
  db.run("INSERT INTO inventory_classification(kind,name) VALUES ('brand','КРЕМ')");
  const lookup = db.query(`SELECT EXISTS (
    SELECT 1 FROM inventory_classification entry WHERE
      ${lowerExpression("entry.name")} = ${lowerExpression("trim(?)")}
  ) AS found`);
  expect(lookup.get(" крем ")).toEqual({ found: 1 });
});

test("Unicode classification keys follow the parent and kind on insert and update", () => {
  const add = db.query(
    "INSERT INTO inventory_classification(id,kind,name,parent_id) VALUES (?,?,?,?)",
  );
  add.run("a", "category", "КРЕМ", null);
  add.run("b", "category", "B", null);
  add.run("c", "brand", "крем", null);
  expect(() => add.run("d", "category", "крем", null)).toThrow(
    /inventory_classification_root_name/,
  );
  add.run("e", "category", "TŌNICO", "a");
  add.run("f", "category", "tōnico", "b");
  expect(() => db.run("UPDATE inventory_classification SET parent_id='a' WHERE id='f'")).toThrow(
    /inventory_classification_child_name/,
  );
  db.run("DELETE FROM inventory_classification WHERE id='e'");
  db.run("UPDATE inventory_classification SET parent_id='a' WHERE id='f'");
  expect(() => add.run("g", "category", "TŌNICO", "a")).toThrow(
    /inventory_classification_child_name/,
  );
});

test("warehouse renames and reactivating a resource enforce Unicode uniqueness", () => {
  db.run("INSERT INTO inventory_warehouse(id,name) VALUES ('a','TŌNICO'),('b','Other')");
  expect(() => db.run("UPDATE inventory_warehouse SET name='tōnico' WHERE id='b'")).toThrow(
    /inventory_warehouse_name_unique/,
  );
  db.run("UPDATE inventory_warehouse SET name='New' WHERE id='a'");
  db.run("UPDATE inventory_warehouse SET name='tōnico' WHERE id='b'");
  db.run(`INSERT INTO resource_pool(id,name,kind,capacity,active,idempotency_key,request_hash)
    VALUES ('a','КРЕМ','room',1,1,'r1','hash'),('b','крем','room',1,0,'r2','hash')`);
  expect(() => db.run("UPDATE resource_pool SET active=1 WHERE id='b'")).toThrow(
    /resource_pool_active_name_unique/,
  );
  db.run("UPDATE resource_pool SET active=0 WHERE id='a'");
  db.run("UPDATE resource_pool SET active=1 WHERE id='b'");
});

test("SQLite conflict modes cannot detach a name from its owner", () => {
  db.run("INSERT INTO inventory_warehouse(id,name) VALUES ('a','КРЕМ'),('b','TŌNICO')");
  for (const mode of ["IGNORE", "REPLACE"]) {
    expect(() =>
      db.run(`INSERT OR ${mode} INTO inventory_warehouse(id,name) VALUES ('c','крем')`),
    ).toThrow(/inventory_warehouse_name_unique/);
    expect(() =>
      db.run(`UPDATE OR ${mode} inventory_warehouse SET name='крем' WHERE id='b'`),
    ).toThrow(/inventory_warehouse_name_unique/);
  }
  expect(db.query("SELECT name FROM inventory_warehouse ORDER BY id").all()).toEqual([
    { name: "КРЕМ" },
    { name: "TŌNICO" },
  ]);
});

test("rebuilding after a trigger-free restore rejects duplicates and rolls back the import", () => {
  const restore = db.transaction((duplicate: boolean) => {
    const triggers = db
      .query<{ name: string; sql: string }, []>(
        "SELECT name, sql FROM sqlite_schema WHERE type='trigger'",
      )
      .all();
    for (const { name } of triggers) db.run(`DROP TRIGGER "${name}"`);
    db.run("INSERT INTO inventory_classification(kind,name) VALUES ('brand','КРЕМ')");
    db.run("INSERT INTO inventory_warehouse(id,name) VALUES ('a','TŌNICO')");
    if (duplicate) db.run("INSERT INTO inventory_warehouse(id,name) VALUES ('b','tōnico')");
    db.run(`INSERT INTO resource_pool(id,name,kind,capacity,idempotency_key,request_hash)
      VALUES ('a','КРЕМ','room',1,'r1','hash')`);
    rebuildNameIndexes(sql);
    for (const trigger of triggers) db.run(trigger.sql);
  });
  expect(() => restore(true)).toThrow(/inventory_warehouse_name_unique/);
  expect(db.query("SELECT name FROM inventory_classification").all()).toEqual([]);
  restore(false);
  rebuildNameIndexes(sql);
  expect(() =>
    db.run("INSERT INTO inventory_classification(kind,name) VALUES ('brand','крем')"),
  ).toThrow(/inventory_classification_root_name/);
  expect(() => db.run("INSERT INTO inventory_warehouse(id,name) VALUES ('b','tōnico')")).toThrow(
    /inventory_warehouse_name_unique/,
  );
  expect(() =>
    db.run(`INSERT INTO resource_pool(id,name,kind,capacity,idempotency_key,request_hash)
    VALUES ('b','крем','room',1,'r2','hash')`),
  ).toThrow(/resource_pool_active_name_unique/);
  expect(db.query("SELECT name FROM inventory_classification").all()).toEqual([{ name: "КРЕМ" }]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("JSON array membership, integer bounds, fingerprints and allowed webhook events", () => {
  user();
  const staff = Bun.randomUUIDv7();
  const combo = Bun.randomUUIDv7();
  const client = Bun.randomUUIDv7();
  db.run("INSERT INTO staff_profile(id, display_name) VALUES (?, 'Ana')", [staff]);
  db.run("INSERT INTO client_profile(id,name) VALUES (?, 'Paz')", [client]);
  expect(db.query("SELECT tags FROM client_profile").get()).toEqual({ tags: "[]" });
  db.run(
    `INSERT INTO service_combination(id,name,service_ids,created_by,idempotency_key,request_fingerprint,fixed_prices_cents,fixed_staff_ids)
    VALUES (?, 'Pair', ?, 'owner', 'key', ?, '[0,999999999]', ?)`,
    [
      combo,
      JSON.stringify([Bun.randomUUIDv7(), Bun.randomUUIDv7()]),
      "a".repeat(64),
      JSON.stringify([staff]),
    ],
  );
  for (const prices of ["[-1,0]", "[0,1000000000]", "[1.2,0]", "[1,null]", "[3]"]) {
    expect(() => db.run("UPDATE service_combination SET fixed_prices_cents=?", [prices])).toThrow(
      /service_combination_fixed_terms/,
    );
  }
  expect(() =>
    db.run("UPDATE service_combination SET request_fingerprint=?", ["A".repeat(64)]),
  ).toThrow(/service_combination_valid/);
  db.run(
    `INSERT INTO appointment(id,staff_id,client_id,starts_at,ends_at,combination_id,combination_staff_ids)
    VALUES (?,?,?,'2026-03-01T09:00:00.000Z','2026-03-01T09:15:00.000Z',?,?)`,
    [Bun.randomUUIDv7(), staff, client, combo, JSON.stringify([staff])],
  );
  expect(() =>
    db.run("UPDATE appointment SET combination_staff_ids=?", [
      JSON.stringify([Bun.randomUUIDv7()]),
    ]),
  ).toThrow(/appointment_combination_staff_valid/);
  const checkout = Bun.randomUUIDv7();
  db.run(
    "INSERT INTO checkout(id,subtotal_cents,total_cents,idempotency_key,request_hash) VALUES (?,100,100,'counter','hash')",
    [checkout],
  );
  // PostgreSQL's ANY returns NULL when it finds only a NULL element, which passes a CHECK.
  db.run(
    `INSERT INTO terminal_charge(id,checkout_id,counter_method_id,amount_cents,idempotency_key,
       request_hash,expires_at,visit_appointment_id,visit_checkout_ids)
    SELECT ?, ?, m.id, 100, 'charge', 'hash', '2026-03-01T10:00:00Z', a.id, '[null]'
    FROM appointment a, counter_payment_method m WHERE m.builtin='cash'`,
    [Bun.randomUUIDv7(), checkout],
  );
  expect(() => db.run("UPDATE terminal_charge SET visit_checkout_ids='[]'")).toThrow(
    /terminal_charge_visit_valid/,
  );
  db.run("UPDATE terminal_charge SET visit_checkout_ids=?", [JSON.stringify([checkout])]);
  db.run(
    `INSERT INTO payment_hook(id,name,url,secret,events)
    VALUES (?, 'Hook', 'https://example.test', 'sample', '["payment.succeeded", "payment.refunded"]')`,
    [Bun.randomUUIDv7()],
  );
  for (const events of ['["payment.failed"]', "[]", "{}", '["payment.succeeded",null]']) {
    expect(() => db.run("UPDATE payment_hook SET events=?", [events])).toThrow(/CHECK/);
  }
});

test("marketing checks distinguish a missing JSON key, JSON null and an array", () => {
  db.run(
    "INSERT INTO marketing_campaign(id,name,channel,request_digest) VALUES (?, 'New', 'email', 'digest')",
    [Bun.randomUUIDv7()],
  );
  expect(() =>
    db.run(`UPDATE marketing_campaign SET audience='{"selectedClientIds":null}'`),
  ).toThrow(/marketing_campaign_purpose_valid/);
  db.run(
    `UPDATE marketing_campaign SET purpose='booking_invitation', audience='{"selectedClientIds":["a"]}'`,
  );
  expect(() => db.run(`UPDATE marketing_campaign SET audience='{"selectedClientIds":[]}'`)).toThrow(
    /marketing_campaign_purpose_valid/,
  );
  expect(() => db.run("UPDATE marketing_campaign SET audience='not json'")).toThrow();
});

test("decimal storage retains trailing zeros and compares bounds as numbers", () => {
  const product = Bun.randomUUIDv7();
  const service = Bun.randomUUIDv7();
  db.run(
    `INSERT INTO retail_product(id,name,sku,price_cents,idempotency_key,request_hash)
    VALUES (?, 'Bottle','ABC',450,'key','hash')`,
    [product],
  );
  db.run("UPDATE retail_product SET sku='Ñ'");
  expect(() => db.run("UPDATE retail_product SET sku='ñ'")).toThrow(/retail_product_sku_canonical/);
  db.run("INSERT INTO service(id,name,duration_minutes,price_cents) VALUES (?,'Cut',20,2000)", [
    service,
  ]);
  db.run(
    "INSERT INTO service_product_usage(service_id,product_id,quantity) VALUES (?,?,'10.200')",
    [service, product],
  );
  expect(db.query("SELECT quantity FROM service_product_usage").get()).toEqual({
    quantity: "10.200",
  });
  for (const invalid of ["1.0000", "10000", "-0.01", "0", "not a number"]) {
    expect(() => db.run("UPDATE service_product_usage SET quantity=?", [invalid])).toThrow();
  }
  const carry = "0.99999999999999999999999";
  db.run("INSERT INTO product_usage_carry(product_id,carry) VALUES (?,?)", [product, carry]);
  expect(db.query("SELECT carry FROM product_usage_carry").get()).toEqual({ carry });
  expect(() => db.run("UPDATE product_usage_carry SET carry='1'")).toThrow(
    /product_usage_carry_valid/,
  );
});
