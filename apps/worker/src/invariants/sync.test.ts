import { expect, test } from "bun:test";
import { flushConstraints, installInvariants, setTransactionSetting } from "./index";
import { at, database, digest } from "./testing";

const marker = (row_id: string) => ({ entity: "live_view", row_id, op: "upsert" });
const upsert = (entity: string, row_id: string) => ({ entity, row_id, op: "upsert" });

test("deferred changes preserve tombstones, parent order and transaction-local acknowledgements", () => {
  using db = database();
  installInvariants(db);
  db.write(() => {
    setTransactionSetting(db, "sob.mutation_id", "mutation");
    db.insert("client_profile", { id: "c", name: "Ana" });
    db.insert("client_care_profile", { client_id: "c" });
    db.exec("DELETE FROM client_care_profile");
    db.exec("UPDATE client_profile SET deleted_at = ?", at("11:00"));
    db.product();
    db.insert("sync_mutation", {
      mutation_id: "mutation",
      device_id: "device",
      kind: "client.create",
      status: "applied",
    });
    expect(db.changes()).toEqual([]);
    flushConstraints(db);
    db.exec("UPDATE retail_product SET price_cents = 600");
  });
  expect(db.changes()).toEqual([
    upsert("client", "c"),
    upsert("client_care", "c"),
    upsert("client_care", "c"),
    marker("intake_records"),
    marker("loyalty"),
    { entity: "client", row_id: "c", op: "delete" },
    marker("commerce"),
  ]);
  db.write(() => {
    db.exec("DELETE FROM client_profile");
    db.exec("UPDATE retail_product SET price_cents = 500");
  });
  expect(db.changes().slice(-2)).toEqual([
    { entity: "client", row_id: "c", op: "delete" },
    marker("commerce"),
  ]);
  expect(db.exec("SELECT applied_seq FROM sync_mutation")).toEqual([{ applied_seq: 6 }]);
});

test("a rejected savepoint leaves neither markers nor settings on the next mutation", () => {
  using db = database();
  db.write(() => {
    expect(() =>
      db.write(() => {
        setTransactionSetting(db, "sob.mutation_id", "rejected");
        db.product();
        flushConstraints(db);
        throw new Error("cancel");
      }),
    ).toThrow("cancel");
    db.insert("sync_mutation", {
      mutation_id: "rejected",
      device_id: "device",
      kind: "product.create",
      status: "rejected",
    });
    db.product();
  });
  expect(db.changes()).toEqual([marker("commerce")]);
  expect(db.exec("SELECT applied_seq FROM sync_mutation")).toEqual([{ applied_seq: null }]);
});

test("live view acknowledgements honor mutation kinds after a partial flush", () => {
  using db = database();
  db.write(() => {
    setTransactionSetting(db, "sob.mutation_id", "m");
    db.product();
    db.insert("whatsapp_connection", {
      waba_id: "business",
      phone_id: "phone",
      phone: "123",
      coexistence: 0,
      encrypted_token: "fixture",
    });
    flushConstraints(db, "sync_whatsapp_settings_live_view");
    expect(db.changes()).toEqual([marker("whatsapp_settings")]);
    db.exec("DELETE FROM whatsapp_connection");
    db.insert("sync_mutation", {
      mutation_id: "m",
      device_id: "device",
      kind: "product.create",
      status: "applied",
    });
  });
  expect(db.changes()).toEqual([
    marker("whatsapp_settings"),
    marker("commerce"),
    marker("whatsapp_desk"),
  ]);
  expect(db.exec("SELECT applied_seq FROM sync_mutation")).toEqual([{ applied_seq: 2 }]);
});

test("catalogue mutations acknowledge only their topic and keep cursors after pruning", () => {
  using db = database();
  db.seed();
  const previous = db.changes().length;
  db.write(() => db.exec("DELETE FROM sync_change"));
  for (const kind of ["resource.update", "combination.create", "client.create"]) {
    db.write(() => {
      setTransactionSetting(db, "sob.mutation_id", kind);
      db.exec("UPDATE resource_pool SET version = version + 1");
      db.insert("service_combination", {
        id: kind,
        name: "Package",
        service_ids: '["cut","style"]',
        created_by: "actor",
        idempotency_key: kind,
        request_fingerprint: digest,
      });
      db.insert("sync_mutation", {
        mutation_id: kind,
        device_id: "device",
        kind,
        status: "applied",
      });
    });
  }
  expect(db.exec("SELECT kind, applied_seq FROM sync_mutation ORDER BY rowid")).toEqual([
    { kind: "resource.update", applied_seq: previous + 1 },
    { kind: "combination.create", applied_seq: previous + 4 },
    { kind: "client.create", applied_seq: null },
  ]);
});

test("only changes that alter a billed visit or booked resources reannounce the appointment", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.visit("a");
    db.visit("b", { staff_id: "t" });
    db.room("r", "b");
    db.checkout({ appointment_id: "a" });
  });
  const before = db.changes().length;
  db.write(() => {
    db.exec("UPDATE resource_reservation SET unit_index = unit_index");
    db.exec("UPDATE resource_reservation SET appointment_id = 'a'");
    db.exec("UPDATE checkout SET status = 'paid'");
    db.exec("UPDATE checkout SET status = 'paid'");
    db.exec("UPDATE checkout SET status = 'refunded'");
    db.exec("DELETE FROM checkout");
  });
  expect(db.changes().slice(before)).toEqual([
    upsert("appointment", "a"),
    upsert("appointment", "b"),
    upsert("appointment", "a"),
    marker("commerce"),
    upsert("appointment", "a"),
    upsert("appointment", "a"),
  ]);
});

test("conditional markers distinguish reward holds and delivery status from metadata edits", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.visit("a");
    db.checkout();
    db.insert("reminder", {
      id: "r",
      appointment_id: "a",
      kind: "confirmation",
      channel: "whatsapp",
      appointment_version: 1,
      scheduled_for: at("10:00"),
    });
    db.insert("checkout_reward", {
      id: "hold",
      checkout_id: "cart",
      client_id: "c",
      kind: "points",
      name: "Reward",
      points_used: 40,
      discount_cents: 40,
      expires_at: at("15:00"),
      idempotency_key: "hold",
      request_hash: digest,
    });
  });
  const before = db.changes().length;
  db.write(() => {
    db.exec("UPDATE reminder SET attempts = 2");
    db.exec("UPDATE checkout_reward SET name = 'Points'");
  });
  expect(db.changes()).toHaveLength(before);
  db.write(() => {
    db.exec("UPDATE reminder SET status = 'sent'");
    db.exec("UPDATE checkout_reward SET state = 'applied'");
  });
  expect(db.changes().slice(before)).toEqual([marker("whatsapp_desk"), marker("loyalty")]);
});

test("campaign deliveries and promotion use emit markers only on meaningful transitions", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.visit("a");
    db.checkout();
    db.insert("promotion", { id: "p", name: "Welcome", code: "HELLO", terms: "{}" });
    db.insert("checkout_reward", {
      id: "discount",
      checkout_id: "cart",
      client_id: "c",
      promotion_id: "p",
      kind: "promotion",
      name: "Welcome",
      discount_cents: 50,
      expires_at: at("15:00"),
      idempotency_key: "discount",
      request_hash: digest,
    });
    db.insert("marketing_campaign", {
      id: "campaign",
      name: "Reviews",
      channel: "email",
      request_digest: digest,
    });
    db.insert("marketing_delivery", {
      id: "delivery",
      campaign_id: "campaign",
      client_id: "c",
      channel: "email",
      occurrence: "first",
      scheduled_for: at("14:00"),
      review_appointment_id: "a",
    });
  });
  const before = db.changes().length;
  db.write(() => {
    db.exec("UPDATE checkout_reward SET state = 'applied'");
    db.exec("UPDATE marketing_delivery SET locked_by = 'worker'");
    db.exec("UPDATE marketing_campaign SET evaluated_at = ?", at("14:05"));
  });
  expect(db.changes()).toHaveLength(before);
  db.write(() => {
    db.exec("UPDATE checkout_reward SET state = 'released'");
    db.exec("UPDATE marketing_delivery SET status = 'sent'");
    db.exec("UPDATE marketing_campaign SET version = version + 1");
  });
  expect(db.changes().slice(before)).toEqual([
    marker("promotions"),
    marker("marketing"),
    marker("review_requests"),
  ]);
});
