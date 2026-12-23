import { Database as SQLite } from "bun:sqlite";
import type { Value } from "./storage";

export function sqliteStorage() {
  const db = new SQLite(":memory:");
  db.exec("pragma foreign_keys = on");
  let depth = 0;
  const sql = {
    exec(source: string, ...args: Value[]) {
      if (args.length > 100) throw new RangeError("Durable Object binding limit");
      const statement = db.prepare<Value[], Value[]>(source);
      try {
        const columnNames = statement.columnNames;
        const rows = statement.values(...args) ?? [];
        return {
          columnNames,
          raw: () =>
            rows.map((row) =>
              row.map((v) =>
                v instanceof Uint8Array ? v.slice().buffer : typeof v === "bigint" ? Number(v) : v,
              ),
            ),
        };
      } finally {
        statement.finalize();
      }
    },
  };
  return {
    sql,
    db,
    async transaction<T>(callback: () => Promise<T>) {
      const savepoint = `tx${++depth}`;
      db.exec(`savepoint ${savepoint}`);
      try {
        const result = await callback();
        db.exec(`release ${savepoint}`);
        return result;
      } catch (error) {
        db.exec(`rollback to ${savepoint}; release ${savepoint}`);
        throw error;
      } finally {
        depth--;
      }
    },
    [Symbol.dispose]() {
      db.close();
    },
  };
}
