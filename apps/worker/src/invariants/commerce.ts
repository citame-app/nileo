import { changed, type Installer, instant, now, rejectIf, type Sql, trigger, uuid } from "./sql";

function installInventory(sql: Installer) {
  trigger(
    sql,
    "warehouse_identity",
    "warehouse_stock",
    "BEFORE UPDATE",
    rejectIf(changed("warehouse_id", "product_id"), "Warehouse stock identity is immutable"),
  );
  for (const [event, delta] of [
    ["INSERT", "NEW.quantity"],
    ["UPDATE", "NEW.quantity - OLD.quantity"],
    ["DELETE", "-OLD.quantity"],
  ] as const) {
    const row = event === "DELETE" ? "OLD" : "NEW";
    trigger(
      sql,
      `warehouse_allocation_${event}`,
      "warehouse_stock",
      `AFTER ${event}`,
      `UPDATE retail_product SET stock_allocated = stock_allocated + (${delta})
       WHERE id = ${row}.product_id`,
      `(${delta}) <> 0`,
    );
  }

  const available = "NEW.stock_on_hand - NEW.stock_reserved";
  const low = `(NEW.active AND ${available} <= NEW.low_stock_threshold)`;
  for (const event of ["INSERT", "UPDATE"]) {
    const announce =
      event === "INSERT" ? "0" : `${available} < OLD.stock_on_hand - OLD.stock_reserved`;
    const fields = "stock_on_hand, stock_reserved, low_stock_threshold, active";
    trigger(
      sql,
      `low_stock_${event}`,
      "retail_product",
      event === "INSERT" ? "AFTER INSERT" : `AFTER UPDATE OF ${fields}`,
      `UPDATE retail_product
       SET low_stock_since = CASE WHEN ${low} THEN ${now} END,
           low_stock_alerted_at = CASE WHEN ${low} AND NOT (${announce}) THEN ${now} END
       WHERE id = NEW.id`,
      `(${low} AND NEW.low_stock_since IS NULL) OR
       (NOT ${low} AND (NEW.low_stock_since IS NOT NULL OR NEW.low_stock_alerted_at IS NOT NULL))`,
    );
  }

  // Materialize the original quantities before decrementing the earliest expiring lots.
  trigger(
    sql,
    "take_from_lots",
    "retail_product",
    "AFTER UPDATE OF stock_on_hand",
    `UPDATE stock_lot SET quantity = max(0, lots.through_lot - (OLD.stock_on_hand - NEW.stock_on_hand))
     FROM (
       SELECT id, quantity AS available, sum(quantity) OVER (
         ORDER BY expires_on NULLS LAST, ${instant("created_at")}, id ROWS UNBOUNDED PRECEDING
       ) AS through_lot
       FROM stock_lot WHERE product_id = NEW.id AND quantity > 0
     ) AS lots
     WHERE stock_lot.id = lots.id
       AND lots.through_lot - lots.available < OLD.stock_on_hand - NEW.stock_on_hand`,
    `NEW.stock_on_hand < OLD.stock_on_hand AND NOT EXISTS (
       SELECT 1 FROM _nileo_context WHERE key = 'sob.lot_taken' AND value = 'on'
     )`,
  );

  sql.exec(`CREATE TABLE IF NOT EXISTS _nileo_sequence(
    name TEXT PRIMARY KEY, value INTEGER NOT NULL
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS _nileo_ledger(
    position INTEGER PRIMARY KEY, movement_id TEXT NOT NULL
  )`);
  trigger(
    sql,
    "queue_ledger",
    "stock_movement",
    "AFTER INSERT",
    "INSERT INTO _nileo_ledger(movement_id) VALUES (NEW.id)",
  );
}

const ledger = "stock_movement_ledger_position_seq";
const ledgerHead =
  "(SELECT coalesce(max(ledger_position), 0) FROM stock_movement WHERE ledger_position > 0)";

export function stampLedger(sql: Sql) {
  // A restored counter can be ahead of the rows left in the ledger.
  sql.exec(`INSERT INTO _nileo_sequence(name, value) VALUES ('${ledger}', ${ledgerHead})
    ON CONFLICT(name) DO UPDATE SET value = max(value, excluded.value)`);
  sql.exec(`WITH numbered AS MATERIALIZED (
    SELECT movement_id, (SELECT value FROM _nileo_sequence WHERE name = '${ledger}')
      + row_number() OVER (ORDER BY position) AS next_position
    FROM _nileo_ledger JOIN stock_movement ON id = movement_id
  )
  UPDATE stock_movement SET ledger_position = numbered.next_position
  FROM numbered WHERE stock_movement.id = numbered.movement_id`);
  sql.exec(`UPDATE _nileo_sequence SET value = max(value, ${ledgerHead}) WHERE name = '${ledger}'`);
  sql.exec("DELETE FROM _nileo_ledger");
}

export function installCommerce(sql: Installer) {
  installInventory(sql);
  for (const event of ["INSERT", "UPDATE"]) {
    trigger(
      sql,
      `service_price_${event}`,
      "service",
      `AFTER ${event}`,
      `INSERT INTO service_price_history(service_id, price_cents, price_type, currency, valid_from)
       VALUES (NEW.id, NEW.price_cents, NEW.price_type, NEW.currency, ${now})`,
      event === "INSERT" ? undefined : changed("price_cents", "price_type", "currency"),
    );

    for (const refund of [false, true]) {
      const table = refund ? "checkout_refund" : "checkout_payment";
      const topic = refund ? "payment.refunded" : "payment.succeeded";
      const ids = refund ? "NEW.payment_id, NEW.id" : "NEW.id, NULL";
      trigger(
        sql,
        `${table}_hooks_${event}`,
        table,
        event === "INSERT" ? "AFTER INSERT" : "AFTER UPDATE OF status",
        `INSERT INTO payment_hook_delivery(id, hook_id, event, payment_id, refund_id)
         SELECT ${uuid}, h.id, '${topic}', ${ids}
         FROM payment_hook h WHERE h.enabled
           AND EXISTS (SELECT 1 FROM json_each(h.events) WHERE value = '${topic}')`,
        `NEW.status = 'succeeded'${event === "UPDATE" ? " AND OLD.status IS NOT NEW.status" : ""}`,
      );
    }
  }

  trigger(
    sql,
    "appointment_context_billing",
    "appointment_context",
    "AFTER UPDATE",
    "UPDATE appointment_context SET billing_version = OLD.billing_version + 1 WHERE id = NEW.id",
    changed("source", "source_ref", "paid", "invoiced", "source_payment_unverified"),
  );
}
