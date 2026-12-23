import { AsyncLocalStorage } from "node:async_hooks";
import { Database as SQLite } from "bun:sqlite";
import { mock } from "bun:test";
import type { TestDatabase } from "@sob/db/testing";
import { createWorkerDb } from "../src/database";
import { installSchema } from "../src/schema";
import {
  installInvariants,
  setTransactionSetting,
  flushConstraints,
  validateCommit,
} from "../src/invariants";

type Value = string | number | null | ArrayBuffer;
function fixture() {
  let db = new SQLite(":memory:");
  const connection = new AsyncLocalStorage<boolean>();
  let queue = Promise.resolve();
  let next = 0;
  const sql = {
    exec(source: string, ...args: Value[]) {
      if (args.length > 100) throw new RangeError("Durable Object binding limit");
      const statement = db.prepare<Value[], Value[]>(source);
      try {
        const columnNames = statement.columnNames;
        const rows = (statement.values(...args) ?? []).map((row) =>
          row.map((v) =>
            v instanceof Uint8Array ? v.slice().buffer : typeof v === "bigint" ? Number(v) : v,
          ),
        );
        const values = rows.map((row) =>
          Object.fromEntries(columnNames.map((name, i) => [name, row[i]])),
        );
        return Object.assign(values, { columnNames, raw: () => rows });
      } finally {
        statement.finalize();
      }
    },
  };
  async function transaction<T>(callback: () => Promise<T>) {
    const nested = connection.getStore();
    const previous = queue;
    let unlock: (() => void) | undefined;
    if (!nested) {
      queue = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      await previous;
    }
    const savepoint = `s${++next}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = await connection.run(true, callback);
      db.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    } finally {
      unlock?.();
    }
  }
  installSchema(sql);
  installInvariants(sql);
  const base = db.serialize();
  return {
    sql,
    transaction,
    reset: async () => {
      db.close();
      db = SQLite.deserialize(base);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON");
    },
    close: async () => db.close(),
  };
}

mock.module("@sob/db/testing", () => ({
  async createTestDatabase(): Promise<TestDatabase> {
    const storage = fixture();
    const db = createWorkerDb<typeof storage.sql>(storage, validateCommit, {
      setTransactionSetting,
      flushConstraints,
    });
    return { db, reset: storage.reset, close: storage.close, url: "sqlite::memory:" };
  },
}));
