import { expect, test } from "bun:test";
import { flushConstraints, installInvariants, setTransactionSetting } from "./index";
import { at, database, digest } from "./testing";

test("the ledger stamps in insertion order, preserves a restored head and rolls back failed stamps", () => {
  using db = database();
  const movement = (id: string) =>
    db.insert("stock_movement", {
      id,
      product_id: "p",
      quantity_delta: 1,
      kind: "receive",
      reason: "receipt",
      idempotency_key: id,
      request_hash: digest,
    });
  const ledger = () =>
    db.exec("SELECT id, ledger_position FROM stock_movement ORDER BY ledger_position");
  db.write(() => {
    db.product();
    db.insert("_nileo_sequence", { name: "stock_movement_ledger_position_seq", value: 17 });
    movement("second");
    movement("first");
    expect(ledger().map((row) => row.ledger_position)).toEqual([0, 0]);
    flushConstraints(db, "stamp_stock_movement_ledger");
    expect(ledger()).toEqual([
      { id: "second", ledger_position: 18 },
      { id: "first", ledger_position: 19 },
    ]);
    expect(db.changes()).toEqual([]);
  });
  expect(() =>
    db.write(() => {
      movement("rejected");
      flushConstraints(db);
      throw new Error("cancel");
    }),
  ).toThrow("cancel");
  db.write(() => movement("next"));
  expect(ledger().at(-1)).toEqual({ id: "next", ledger_position: 20 });
  expect(db.changes()).toHaveLength(2);
});

test("stock drops consume dated lots first, preserve manual write-offs and start one alert period", () => {
  using db = database();
  const status = () =>
    db.exec("SELECT low_stock_since, low_stock_alerted_at FROM retail_product")[0];
  const lots = () =>
    db.exec("SELECT quantity FROM stock_lot ORDER BY id").map((row) => row.quantity);
  db.write(() => {
    db.product();
    for (const [id, expires, quantity] of [
      ["a", null, 2],
      ["b", "2026-04-04", 3],
      ["c", "2026-03-10", 3],
    ] as const) {
      db.insert("stock_lot", {
        id,
        product_id: "p",
        code: id,
        expires_on: expires,
        quantity,
        received_quantity: quantity,
      });
    }
    db.exec("UPDATE retail_product SET stock_on_hand = 4");
  });
  expect(lots()).toEqual([2, 2, 0]);
  db.write(() => {
    db.exec("UPDATE stock_lot SET quantity = 0 WHERE id = 'a'");
    setTransactionSetting(db, "sob.lot_taken", "on");
    db.exec("UPDATE retail_product SET stock_on_hand = 2");
  });
  expect(lots()).toEqual([0, 2, 0]);
  const low = status();
  expect(low).toEqual({
    low_stock_since: expect.stringMatching(/\.\d{6}Z$/),
    low_stock_alerted_at: null,
  });
  db.write(() => db.exec("UPDATE retail_product SET stock_on_hand = 1"));
  expect(lots()).toEqual([0, 1, 0]);
  expect(status()).toEqual(low);
  db.write(() => db.exec("UPDATE retail_product SET stock_on_hand = 5"));
  expect(status()).toEqual({ low_stock_since: null, low_stock_alerted_at: null });
  db.write(() => db.exec("UPDATE retail_product SET low_stock_threshold = 6"));
  expect(status()?.low_stock_since).toBeString();
  expect(status()?.low_stock_alerted_at).toBe(status()?.low_stock_since);
});

test("reinstalling stock triggers consumes equally dated lots by instant across timestamp formats", () => {
  using db = database();
  db.exec("DROP TRIGGER _nileo_take_from_lots");
  db.exec(`CREATE TRIGGER _nileo_take_from_lots AFTER UPDATE OF stock_on_hand ON retail_product
    BEGIN UPDATE stock_lot SET quantity = quantity - 1 WHERE id = (
      SELECT id FROM stock_lot WHERE product_id = NEW.id ORDER BY created_at, id LIMIT 1
    ); END`);
  installInvariants(db);
  db.write(() => {
    db.product({ stock_on_hand: 2 });
    for (const [id, created_at] of [
      ["a", "2026-03-09T12:00:00.123001Z"],
      ["b", "2026-03-09T12:00:00.123Z"],
    ] as const) {
      db.insert("stock_lot", {
        id,
        product_id: "p",
        code: id,
        expires_on: "2026-04-04",
        created_at,
        quantity: 1,
        received_quantity: 1,
      });
    }
    db.exec("UPDATE retail_product SET stock_on_hand = 1");
  });
  expect(db.exec("SELECT id, quantity FROM stock_lot ORDER BY id")).toEqual([
    { id: "a", quantity: 1 },
    { id: "b", quantity: 0 },
  ]);
});

test("warehouse writes update allocated stock and cannot consume reserved units or change identity", () => {
  using db = database();
  const allocated = () => db.exec("SELECT stock_allocated FROM retail_product")[0]?.stock_allocated;
  db.write(() => {
    db.product({ stock_reserved: 3 });
    db.insert("inventory_warehouse", { id: "w", name: "Warehouse" });
    db.insert("warehouse_stock", { warehouse_id: "w", product_id: "p", quantity: 3 });
  });
  expect(allocated()).toBe(3);
  db.write(() => db.exec("UPDATE warehouse_stock SET quantity = 5"));
  expect(allocated()).toBe(5);
  expect(() => db.write(() => db.exec("UPDATE warehouse_stock SET quantity = 6"))).toThrow(
    "retail_product_warehouse_allocation_valid",
  );
  expect(() =>
    db.write(() => db.exec("UPDATE warehouse_stock SET product_id = 'missing'")),
  ).toThrow("23514");
  expect(allocated()).toBe(5);
  db.write(() => db.exec("DELETE FROM warehouse_stock"));
  expect(allocated()).toBe(0);
});

test("payments and refunds enqueue one delivery per enabled subscriber on success only", () => {
  using db = database();
  db.write(() => {
    db.checkout();
    for (const [id, enabled, events] of [
      ["both", 1, ["payment.succeeded", "payment.refunded"]],
      ["refund", 1, ["payment.refunded"]],
      ["off", 0, ["payment.succeeded", "payment.refunded"]],
    ] as const) {
      db.insert("payment_hook", {
        id,
        enabled,
        events: JSON.stringify(events),
        name: id,
        url: "https://example.test/hook",
        secret: "fixture",
      });
    }
    db.insert("checkout_payment", {
      id: "pay",
      checkout_id: "cart",
      method: "cash",
      amount_cents: 400,
      idempotency_key: "pay",
      request_hash: digest,
    });
    expect(db.exec("SELECT * FROM payment_hook_delivery")).toEqual([]);
    db.exec("UPDATE checkout_payment SET status = 'succeeded'");
    db.exec("UPDATE checkout_payment SET status = 'succeeded'");
    db.insert("checkout_refund", {
      id: "refund",
      payment_id: "pay",
      status: "succeeded",
      reason: "return",
      amount_cents: 400,
      idempotency_key: "refund",
      request_hash: digest,
    });
  });
  const rows = db.exec(
    "SELECT id, hook_id, event, payment_id, refund_id FROM payment_hook_delivery ORDER BY event, hook_id",
  );
  expect(rows.map(({ id }) => id)).toEqual(
    Array(3).fill(
      expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/),
    ),
  );
  expect(rows.map((row) => [row.hook_id, row.event, row.payment_id, row.refund_id])).toEqual([
    ["both", "payment.refunded", "pay", "refund"],
    ["refund", "payment.refunded", "pay", "refund"],
    ["both", "payment.succeeded", "pay", null],
  ]);
});

test("only pricing and billing changes advance the matching histories", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.insert("service", { id: "cut", name: "Cut", duration_minutes: 20, price_cents: 1200 });
    db.exec("UPDATE service SET name = 'Trim'");
    db.exec("UPDATE service SET price_cents = 1500");
    db.exec("UPDATE service SET price_type = 'from'");
    db.visit("a");
    db.insert("appointment_context", { id: "context", appointment_id: "a", service_position: 0 });
    db.exec("UPDATE appointment_context SET internal_note = 'counter'");
    db.exec("UPDATE appointment_context SET paid = 1, invoiced = 1");
    db.exec("UPDATE appointment_context SET paid = 1");
    db.exec("UPDATE appointment_context SET source_payment_unverified = 1, billing_version = 999");
  });
  expect(db.exec("SELECT price_cents, price_type FROM service_price_history ORDER BY id")).toEqual([
    { price_cents: 1200, price_type: "fixed" },
    { price_cents: 1500, price_type: "fixed" },
    { price_cents: 1500, price_type: "from" },
  ]);
  for (const { valid_from } of db.exec("SELECT valid_from FROM service_price_history"))
    expect(valid_from).toMatch(/\.\d{6}Z$/);
  expect(db.exec("SELECT billing_version FROM appointment_context")).toEqual([
    { billing_version: 3 },
  ]);
});

test("fiscal history is append-only and issued invoices allow only tax authority responses", () => {
  using db = database();
  db.write(() => {
    db.checkout();
    db.insert("fiscal_invoice", {
      id: "f",
      kind: "F2",
      series: "A",
      year: 2026,
      number: 1,
      full_number: "A1",
      checkout_id: "cart",
      issued_at: at("13:00"),
      issue_date: "2026-03-09",
      issuer_name: "Salon",
      issuer_tax_id: "test",
      issuer_address: "Street",
      lines: "[]",
      breakdown: "[]",
      total_cents: 400,
      tax_cents: 0,
      sequence: 1,
      hash: digest,
      record_timestamp: at("13:00"),
      qr_url: "test",
      aeat_payload: "xml",
    });
    db.exec("UPDATE fiscal_invoice SET aeat_status = 'accepted', aeat_response = 'ok'");
    db.insert("fiscal_delivery", { invoice_id: "f", sequence: 2, environment: "test" });
    db.insert("fiscal_action", {
      sequence: 2,
      invoice_id: "f",
      operation: "correct",
      request_id: "r",
      actor_id: "a",
      reason: "correction",
      previous_hash: digest,
      hash: digest,
      stamp: at("13:00"),
      payload: "xml",
    });
    db.insert("fiscal_journal", {
      position: 1,
      occurred_at: at("13:00"),
      event: "issue",
      hash: digest,
      document: "record",
    });
    db.insert("fiscal_b2b", {
      seq: 1,
      message_id: "m",
      reference: "ref",
      direction: "out",
      state: "invoice",
      payload: "{}",
    });
  });
  expect(db.exec("SELECT aeat_response FROM fiscal_invoice")).toEqual([{ aeat_response: "ok" }]);
  for (const [table, column] of [
    ["fiscal_invoice", "hash"],
    ["fiscal_action", "hash"],
    ["fiscal_journal", "hash"],
    ["fiscal_b2b", "reference"],
  ]) {
    expect(() => db.write(() => db.exec(`UPDATE ${table} SET ${column} = 'change'`))).toThrow(
      "23514",
    );
    expect(() => db.write(() => db.exec(`DELETE FROM ${table}`))).toThrow("23514");
  }
  expect(() =>
    db.write(() =>
      db.exec(
        `INSERT OR REPLACE INTO fiscal_journal
    (position, occurred_at, event, hash, document)
    VALUES (1, ?, 'replace', 'other', 'overwrite')`,
        at("14:00"),
      ),
    ),
  ).toThrow("23514");
});
