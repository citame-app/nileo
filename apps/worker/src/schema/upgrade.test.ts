import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { installInvariants, validateCommit } from "../invariants";
import { bunStorage } from "../transfer/local";
import { installSchema, previousSchema, schemaDDL, schemaVersion } from "./index";

// Derive the exact pilot DDL without bundling a second copy of the complete schema.
const capitals = "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞĀĂĄĆČĎĐĒĖĘĚĞĢİĶŁŃŇŐŒŘŚŞŠŢŤŮŰŸŹŻŽȘȚẞ";
const folded = [...capitals].reduce(
  (sql, c) => `replace(${sql}, '${c}', '${c === "İ" ? "i" : c.toLowerCase()}')`,
  "lower(name)",
);
const v4 = schemaDDL.map((ddl) =>
  ddl.startsWith('CREATE TABLE IF NOT EXISTS "user_calendar_preference"')
    ? ddl.replace('  "filters" TEXT,\n', "")
    : ddl,
);
const v3 = v4.filter((ddl) => !ddl.includes('"booking_access_settings"'));
const v2 = v3.filter((ddl) => !ddl.includes('"payment_settings"'));
test("v4 upgrades calendar preferences once without losing layout", () => {
  const db = new Database(":memory:", { strict: true });
  try {
    for (const statement of v4) db.run(statement);
    db.run("CREATE TABLE _nileo_schema(version INTEGER PRIMARY KEY,digest TEXT NOT NULL)");
    db.run("INSERT INTO _nileo_schema VALUES (4,?)", [
      createHash("sha256").update(JSON.stringify(v4)).digest("hex"),
    ]);
    db.run("PRAGMA foreign_keys=OFF");
    db.run(
      "INSERT INTO user_calendar_preference(user_id,default_view,density) VALUES('u','week','normal')",
    );
    const storage = bunStorage(db);
    storage.transactionSync(() => installSchema(storage.sql));
    storage.transactionSync(() => installSchema(storage.sql));
    expect(
      db.query("SELECT default_view,density,filters FROM user_calendar_preference").values(),
    ).toEqual([["week", "normal", null]]);
  } finally {
    db.close();
  }
});
test("v3 adds booking access once and preserves payment credentials", () => {
  const db = new Database(":memory:", { strict: true });
  try {
    for (const statement of v3) db.run(statement);
    db.run("CREATE TABLE _nileo_schema(version INTEGER PRIMARY KEY,digest TEXT NOT NULL)");
    db.run("INSERT INTO _nileo_schema VALUES (3,?)", [
      createHash("sha256").update(JSON.stringify(v3)).digest("hex"),
    ]);
    db.run(
      "INSERT INTO payment_settings(revision,ciphertext,updated_by) VALUES(2,'original','owner')",
    );
    const storage = bunStorage(db);
    const upgrade = () => storage.transactionSync(() => installSchema(storage.sql));
    upgrade();
    db.run(
      "INSERT INTO booking_access_settings(revision,ciphertext,updated_by) VALUES(1,'sealed','owner')",
    );
    upgrade();
    expect(db.query("SELECT ciphertext FROM booking_access_settings").values()).toEqual([
      ["sealed"],
    ]);
    expect(db.query("SELECT ciphertext FROM payment_settings").values()).toEqual([["original"]]);
  } finally {
    db.close();
  }
});

test("v2 adds payment settings without replacing existing tables", () => {
  const db = new Database(":memory:", { strict: true });
  try {
    for (const statement of v2) db.run(statement);
    db.run("CREATE TABLE _nileo_schema(version INTEGER PRIMARY KEY,digest TEXT NOT NULL)");
    db.run("INSERT INTO _nileo_schema VALUES (2,?)", [
      createHash("sha256").update(JSON.stringify(v2)).digest("hex"),
    ]);
    db.run("INSERT INTO inventory_warehouse(id,name) VALUES ('w','Existing')");
    const storage = bunStorage(db);
    storage.transactionSync(() => installSchema(storage.sql));
    db.run(
      "INSERT INTO payment_settings(revision,ciphertext,updated_by) VALUES(1,'sealed','owner')",
    );
    storage.transactionSync(() => installSchema(storage.sql));
    expect(db.query("SELECT name FROM inventory_warehouse WHERE id='w'").get()).toEqual({
      name: "Existing",
    });
    expect(db.query("SELECT revision FROM booking_access_settings").values()).toEqual([]);
    expect(db.query("SELECT revision FROM payment_settings").get()).toEqual({ revision: 1 });
  } finally {
    db.close();
  }
});

const ddl = v2
  .filter(
    (statement) =>
      !statement.includes("_nileo_lower") &&
      !statement.startsWith("CREATE TRIGGER") &&
      !statement.startsWith("CREATE TABLE IF NOT EXISTS _nileo_fold_"),
  )
  .map((statement) =>
    statement
      .replaceAll("%f000Z", "%fZ")
      .replaceAll("00.000000Z", "00.000Z")
      .replace('ON "_nileo_fold_', 'ON "')
      .replace("lower(name)", folded),
  );

function pilot() {
  expect(createHash("sha256").update(JSON.stringify(ddl)).digest("hex")).toBe(
    previousSchema.digest,
  );
  const db = new Database(":memory:", { strict: true });
  const storage = bunStorage(db);
  for (const statement of ddl) db.run(statement);
  db.run(
    "CREATE TABLE _nileo_schema(version INTEGER PRIMARY KEY,digest TEXT NOT NULL,installed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))) STRICT",
  );
  db.run("INSERT INTO _nileo_schema(version,digest) VALUES(?,?)", [
    previousSchema.version,
    previousSchema.digest,
  ]);
  db.exec(`
    INSERT INTO "user"(id,name,email,_nileo_xmin) VALUES('u','Ana','a@example.test',7);
    INSERT INTO staff_profile(id,display_name,user_id) VALUES('s','Ana','u');
    INSERT INTO sync_change(seq,entity,row_id,op) VALUES(17,'staff','s','upsert');
    UPDATE sqlite_sequence SET seq=23 WHERE name='sync_change';
    INSERT INTO inventory_warehouse(id,name) VALUES ('w','TŌNICO');
    UPDATE counter_payment_method SET enabled=0 WHERE builtin='cash';
    INSERT INTO account_email_outbox(id, idempotency_key, throttle_key,payload, expires_at, scheduled_for)
      VALUES('a','i','k','x','2026-03-31T23:59:59.999Z','2026-03-31T22:00:00.000900Z');
    CREATE TABLE _nileo_account_dispatch(id TEXT PRIMARY KEY REFERENCES account_email_outbox(id) ON DELETE CASCADE);
    INSERT INTO _nileo_account_dispatch(id) VALUES('a');
  `);
  installInvariants(storage.sql);
  const upgrade = () =>
    storage.transactionSync(() => {
      installSchema(storage.sql);
      installInvariants(storage.sql);
    });
  return { db, upgrade };
}

test("v1 upgrades keep pending deliveries, defaults, versions, Unicode keys and sync sequence gaps", () => {
  const { db, upgrade } = pilot();
  try {
    upgrade();
    upgrade();
    expect(db.query("SELECT revision FROM booking_access_settings").values()).toEqual([]);
    expect(db.query("SELECT max(version) FROM _nileo_schema").values()[0]).toEqual([schemaVersion]);
    expect(db.query("SELECT id FROM _nileo_account_dispatch").values()).toEqual([["a"]]);
    expect(db.query("SELECT expires_at, scheduled_for FROM account_email_outbox").values()).toEqual(
      [["2026-03-31T23:59:59.999000Z", "2026-03-31T22:00:00.000900Z"]],
    );
    expect(
      db.query("SELECT enabled FROM counter_payment_method WHERE builtin='cash'").values(),
    ).toEqual([[0]]);
    expect(db.query("SELECT _nileo_xmin FROM user").values()).toEqual([[7]]);
    expect(db.query("SELECT seq FROM sync_change").values()).toEqual([[17]]);
    expect(
      db
        .query(
          "INSERT INTO sync_change(entity,row_id,op) VALUES('staff','t','delete') RETURNING seq,length(created_at)",
        )
        .values(),
    ).toEqual([[24, 27]]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() =>
      db.run("INSERT INTO inventory_warehouse(id,name) VALUES('collision','tōnico')"),
    ).toThrow(/UNIQUE/);
  } finally {
    db.close();
  }
});

test("incompatible names or an active transfer keep v1 intact", () => {
  const { db, upgrade } = pilot();
  try {
    db.exec(
      "CREATE TABLE _nileo_transfer(id INTEGER PRIMARY KEY, state TEXT NOT NULL); INSERT INTO _nileo_transfer VALUES(1,'{}')",
    );
    expect(upgrade).toThrow(/transfer/i);
    db.run("DELETE FROM _nileo_transfer");
    db.run("INSERT INTO inventory_warehouse(id,name) VALUES('v','tōnico')");
    validateCommit(bunStorage(db).sql);
    expect(upgrade).toThrow(/UNIQUE/);
    expect(db.query("SELECT digest FROM _nileo_schema").values()).toEqual([
      [previousSchema.digest],
    ]);
    expect(db.query("SELECT count(*) FROM inventory_warehouse").values()).toEqual([[2]]);
    expect(db.query("SELECT id FROM _nileo_account_dispatch").values()).toEqual([["a"]]);
    expect(db.query("SELECT length(expires_at) FROM account_email_outbox").values()).toEqual([
      [24],
    ]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

test("unexpected pilot fields are never discarded", () => {
  const { db, upgrade } = pilot();
  try {
    db.run("ALTER TABLE user ADD COLUMN unrecognized TEXT NOT NULL DEFAULT 'retained'");
    expect(upgrade).toThrow(/schema mismatch/);
    expect(db.query("SELECT unrecognized FROM user").values()).toEqual([["retained"]]);
  } finally {
    db.close();
  }
});
