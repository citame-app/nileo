import { changed, type Installer, type Sql, trigger } from "./sql";

// These tables invalidate a view on every insert, update and delete. The conditional
// triggers below share the same per-transaction topic marker.
const topics = {
  commerce: [
    "appointment_direct_cost",
    "cash_movement",
    "cash_session",
    "checkout",
    "checkout_line",
    "checkout_payment",
    "checkout_refund",
    "commission_payout",
    "gift_card",
    "gift_offer",
    "inventory_brand_logo",
    "inventory_classification",
    "inventory_supplier",
    "inventory_warehouse",
    "purchase_order",
    "retail_product",
    "retail_product_photo",
    "stock_movement",
  ],
  booking_policy: ["booking_policy"],
  email_delivery: ["email_delivery"],
  inbox: ["calendar_notice_archive"],
  loyalty: ["loyalty_lot", "loyalty_movement", "loyalty_program"],
  messages: ["client_message", "client_message_read"],
  peak_prices: ["peak_price_policy"],
  portfolio: ["portfolio_photo"],
  promotions: ["promotion"],
  resource_catalogue: ["resource_pool", "service_resource"],
  service_combinations: ["service_combination"],
  waitlist: ["waitlist_entry", "waitlist_offer", "waitlist_policy"],
  whatsapp_desk: ["whatsapp_connection"],
  whatsapp_settings: ["whatsapp_connection"],
};

const events = ["INSERT", "UPDATE", "DELETE"] as const;
type Event = (typeof events)[number];

function live(topic: string, when = "1") {
  return `INSERT INTO _nileo_sync(entity, row_id, op)
    SELECT 'live_view', '${topic}', 'upsert'
    WHERE (${when}) AND NOT EXISTS (
      SELECT 1 FROM _nileo_context WHERE key = 'sob.live_view_${topic}'
    ) ON CONFLICT DO NOTHING`;
}

function record(entity: string, id: string, op: string, when = "1") {
  return `INSERT INTO _nileo_sync(entity, row_id, op, acknowledge)
    SELECT '${entity}', ${id}, ${op}, 1 WHERE ${when}`;
}

function billed(row: string) {
  return `${row}.status IN ('paid', 'partially_refunded', 'refunded')`;
}

function syncedChanges(event: Event) {
  const updating = event === "UPDATE";
  const row = event === "DELETE" ? "OLD" : "NEW";
  const changes = new Map<string, string[]>();
  function add(table: string, statement: string) {
    const statements = changes.get(table) ?? [];
    statements.push(statement);
    changes.set(table, statements);
  }

  // PostgreSQL fires the triggers of each row in name order. Keep a single SQLite
  // trigger per event and table so cursor ordering never depends on creation order.
  if (updating) {
    const identity = changed("merged_into_id", "deleted_at");
    add("client_profile", live("intake_records", identity));
    add("client_profile", live("loyalty", identity));
  }
  for (const [table, entity] of Object.entries({
    appointment: "appointment",
    client_profile: "client",
    service: "service",
    service_staff: "service_staff",
    staff_profile: "staff",
    time_off: "time_off",
    working_hours: "working_hours",
    salon_settings: "salon_settings",
    date_shift: "date_shift",
  })) {
    const soft = table !== "salon_settings" && table !== "date_shift";
    const op =
      event === "DELETE"
        ? "'delete'"
        : soft
          ? "CASE WHEN NEW.deleted_at IS NULL THEN 'upsert' ELSE 'delete' END"
          : "'upsert'";
    add(table, record(entity, `${row}.id`, op));
  }
  add("appointment_service", record("appointment", `${row}.appointment_id`, "'upsert'"));
  for (const table of ["client_care_profile", "client_body_mark", "client_ipl_session"]) {
    add(table, record("client_care", `${row}.client_id`, "'upsert'"));
  }
  const billing = updating
    ? `${changed("status")} AND (${billed("OLD")} OR ${billed("NEW")})`
    : billed(row);
  add(
    "checkout",
    record(
      "appointment",
      `${row}.appointment_id`,
      "'upsert'",
      `${row}.appointment_id IS NOT NULL AND ${billing}`,
    ),
  );

  // 0124 announces both affected appointments, even when an allocation changes
  // ownership. Repacking identical units does not change the booked resources.
  add(
    "resource_reservation",
    `INSERT INTO _nileo_sync(entity, row_id, op)
    SELECT DISTINCT 'appointment', id, 'upsert' FROM (
      SELECT ${row}.appointment_id AS id ${updating ? "UNION ALL SELECT OLD.appointment_id" : ""}
    ) WHERE id IS NOT NULL
      ${updating ? `AND ${changed("appointment_id", "resource_id", "name", "service_position")}` : ""}
    ORDER BY id`,
  );

  for (const [topic, tables] of Object.entries(topics)) {
    for (const table of tables) add(table, live(topic));
  }
  if (event !== "DELETE") {
    add("intake_form", live("intake_forms"));
    for (const table of ["stamp_card", "stamp_program", "stamp_reward_notice_read"]) {
      add(table, live("loyalty"));
    }
  }
  if (event === "INSERT") add("intake_submission", live("intake_records"));
  add("review", live("review_requests", updating ? changed("version") : "1"));
  add("marketing_campaign", live("marketing", updating ? changed("version", "status") : "1"));
  const delivery = updating ? ` AND ${changed("status")}` : "";
  add("marketing_delivery", live("marketing", `${row}.campaign_id IS NOT NULL${delivery}`));
  add(
    "marketing_delivery",
    live("review_requests", `${row}.review_appointment_id IS NOT NULL${delivery}`),
  );

  const held = (ref: string) => `(${ref}.kind = 'points' AND ${ref}.state = 'held')`;
  const used = (ref: string) =>
    `CASE WHEN ${ref}.state IN ('held', 'applied') THEN ${ref}.promotion_id END`;
  add(
    "checkout_reward",
    live(
      "loyalty",
      updating
        ? `${held("OLD")} IS NOT ${held("NEW")} OR (${held("NEW")} AND ${changed("client_id", "points_used")})`
        : held(row),
    ),
  );
  add(
    "checkout_reward",
    live(
      "promotions",
      updating ? `${used("OLD")} IS NOT ${used("NEW")}` : `${used(row)} IS NOT NULL`,
    ),
  );
  add(
    "reminder",
    live(
      "whatsapp_desk",
      updating
        ? `(NEW.channel = 'whatsapp' OR OLD.channel = 'whatsapp') AND ${changed(
            "channel",
            "kind",
            "status",
            "whatsapp_delivery",
            "last_error",
            "scheduled_for",
            "updated_at",
          )}`
        : `${row}.channel = 'whatsapp'`,
    ),
  );
  return changes;
}

export function installSync(sql: Installer) {
  sql.exec(`CREATE TABLE IF NOT EXISTS _nileo_sync(
    position INTEGER PRIMARY KEY, entity TEXT NOT NULL, row_id TEXT NOT NULL,
    op TEXT NOT NULL, acknowledge INTEGER NOT NULL DEFAULT 0
  )`);
  sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS _nileo_one_marker
    ON _nileo_sync(row_id) WHERE entity = 'live_view'`);
  for (const event of events) {
    for (const [table, statements] of syncedChanges(event)) {
      trigger(sql, `sync_${table}_${event}`, table, `AFTER ${event}`, statements.join(";\n"));
    }
  }
}

// The mutation row is inserted after the business writes. Only ordinary sync
// entries and the topics listed in migration 0117 acknowledge a mutation.
const acknowledges = `acknowledge = 1 OR (entity = 'live_view' AND (
  (row_id = 'resource_catalogue' AND kind IN ('resource.create', 'resource.update')) OR
  (row_id = 'service_combinations' AND kind IN ('combination.create', 'combination.update')) OR
  (row_id = 'commerce' AND kind IN (
    'product.create', 'product.update', 'product.photo', 'supplier.save', 'stock.receipt',
    'purchase_order.write', 'warehouse.save', 'warehouse.transfer', 'warehouse.adjust',
    'inventory.classification_save', 'inventory.classification_reorder', 'inventory.brand_logo'
  ))
))`;

export function flushSync(sql: Sql, committing: boolean, whatsappOnly = false) {
  const where = whatsappOnly ? "entity = 'live_view' AND row_id = 'whatsapp_settings'" : "1";
  sql.exec(`INSERT INTO sync_change(entity, row_id, op)
    SELECT entity, row_id, op FROM _nileo_sync WHERE ${where} ORDER BY position`);
  if (!whatsappOnly) {
    // A single ordered INSERT assigns consecutive cursor values. Count later
    // events instead of assuming queue positions are contiguous after a partial flush.
    sql.exec(`UPDATE sync_mutation SET applied_seq = COALESCE((
      SELECT (SELECT max(seq) FROM sync_change) -
        (SELECT count(*) FROM _nileo_sync later WHERE later.position > event.position)
      FROM _nileo_sync event WHERE ${acknowledges} ORDER BY position DESC LIMIT 1
    ), applied_seq)
    WHERE mutation_id = (SELECT value FROM _nileo_context WHERE key = 'sob.mutation_id')`);
  }
  if (!committing) {
    sql.exec(`INSERT INTO _nileo_context(key, value)
      SELECT 'sob.live_view_' || row_id, '1' FROM _nileo_sync
      WHERE entity = 'live_view' AND ${where} ON CONFLICT DO NOTHING`);
  }
  sql.exec(`DELETE FROM _nileo_sync WHERE ${where}`);
}
