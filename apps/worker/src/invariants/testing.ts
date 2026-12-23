import { Database } from "bun:sqlite";
import { installSchema } from "../schema";
import { installInvariants, validateCommit } from "./index";

type Value = string | number | ArrayBuffer | null;
export const at = (time: string) => `2026-03-09T${time}:00.000000Z`;
export const digest = "a".repeat(64);

export function database() {
  const db = new Database(":memory:");
  function exec(query: string, ...params: Value[]) {
    using statement = db.prepare<Record<string, unknown>, Value[]>(query);
    return statement.all(...params);
  }
  const sql = { exec };
  installSchema(sql);
  installInvariants(sql);
  function insert(table: string, row: Record<string, Value>) {
    const columns = Object.keys(row);
    exec(
      `INSERT INTO "${table}" (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ...Object.values(row),
    );
  }
  const write = db.transaction((run: () => void) => {
    run();
    validateCommit(sql);
  });
  const changes = () => exec("SELECT entity, row_id, op FROM sync_change ORDER BY seq");
  function seed() {
    write(() => {
      insert("user", { id: "actor", name: "Owner", email: "actor@example.test" });
      insert("client_profile", { id: "c", name: "Client" });
      insert("staff_profile", { id: "s", display_name: "Ana" });
      insert("staff_profile", { id: "t", display_name: "Bea" });
      insert("resource_pool", {
        id: "room",
        name: "Room",
        kind: "room",
        capacity: 1,
        idempotency_key: "k",
        request_hash: digest,
      });
    });
  }
  function visit(id: string, extra: Record<string, Value> = {}) {
    insert("appointment", {
      id,
      staff_id: "s",
      client_id: "c",
      starts_at: at("12:00"),
      ends_at: at("13:00"),
      ...extra,
    });
  }
  function room(id: string, appointment: string, extra: Record<string, Value> = {}) {
    insert("resource_reservation", {
      id,
      appointment_id: appointment,
      resource_id: "room",
      name: "Room",
      service_position: 0,
      unit_index: 0,
      offset_minutes: 0,
      end_offset_minutes: 60,
      starts_at: at("12:00"),
      ends_at: at("13:00"),
      ...extra,
    });
  }
  function product(extra: Record<string, Value> = {}) {
    insert("retail_product", {
      id: "p",
      name: "Product",
      sku: "SKU",
      price_cents: 400,
      stock_on_hand: 8,
      low_stock_threshold: 2,
      idempotency_key: "product",
      request_hash: digest,
      ...extra,
    });
  }
  function checkout(extra: Record<string, Value> = {}) {
    insert("checkout", {
      id: "cart",
      subtotal_cents: 400,
      total_cents: 400,
      idempotency_key: "cart",
      request_hash: digest,
      ...extra,
    });
  }
  return {
    exec,
    insert,
    write,
    changes,
    seed,
    visit,
    room,
    product,
    checkout,
    [Symbol.dispose]: () => db.close(),
  };
}
