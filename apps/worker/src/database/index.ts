import type { Database } from "@sob/db";
import {
  createTableRelationsHelpers,
  DrizzleQueryError,
  extractTablesRelationalConfig,
  NoopLogger,
  type ExtractTablesWithRelations,
} from "drizzle-orm";
import { NoopCache } from "drizzle-orm/cache/core";
import {
  PgSession,
  type PgTransactionConfig,
  type PreparedQueryConfig,
  type SelectedFieldsOrdered,
} from "drizzle-orm/pg-core";
import {
  PgProxyTransaction,
  PgRemoteDatabase,
  PreparedQuery,
  type PgRemoteQueryResultHKT,
} from "drizzle-orm/pg-proxy";
import * as schema from "../../../../packages/db/src/schema";
import { execute, type Scope } from "./execute";
import { databaseError, type ConstraintHooks, type WorkerSql, type WorkerStorage } from "./storage";
import { timestamp } from "./time";
import { bind, WorkerDialect, type WorkerQuery } from "./values";

type Schema = typeof schema;
type Tables = ExtractTablesWithRelations<Schema>;
type Transaction = PgProxyTransaction<Schema, Tables>;
const dialect = new WorkerDialect();
const { tables, tableNamesMap } = extractTablesRelationalConfig<Tables>(
  schema,
  createTableRelationsHelpers,
);
const relations = { fullSchema: schema, schema: tables, tableNamesMap };

// DrizzleQueryError interpolates every binding into its message, including
// secrets and personal data. Keep only the original driver/domain exception.
class WorkerPreparedQuery<T extends PreparedQueryConfig> extends PreparedQuery<T> {
  override async execute(placeholders?: Record<string, unknown>): Promise<T["execute"]> {
    try {
      return await super.execute(placeholders);
    } catch (error) {
      if (error instanceof DrizzleQueryError) {
        throw error.cause instanceof Error
          ? error.cause
          : new Error("Worker database query failed");
      }
      throw error;
    }
  }
}

export function createWorkerDb<Sql extends WorkerSql>(
  storage: WorkerStorage<Sql>,
  validateCommit: (sql: Sql) => void | Promise<void>,
  hooks?: ConstraintHooks<Sql>,
): Database {
  async function atomic<T>(
    parent: Scope | undefined,
    callback: (scope: Scope) => Promise<T>,
    config?: PgTransactionConfig,
  ): Promise<T> {
    if (parent?.closed) throw new Error("Transaction already closed");
    if (config?.deferrable) throw new Error("Deferrable transactions are unsupported");
    // On a SQLite-backed Durable Object, storage.sql participates in the active
    // transaction. A nested storage.transaction is a real rollback boundary.
    try {
      return await storage.transaction(async () => {
        const scope: Scope = {
          now: parent?.now ?? timestamp(new Date()),
          readOnly: parent?.readOnly || config?.accessMode === "read only",
          written: false,
          closed: false,
        };
        try {
          const result = await callback(scope);
          if (scope.failure) throw scope.failure;
          if (scope.written) {
            if (parent) parent.written = true;
            else await validateCommit(storage.sql);
          }
          return result;
        } finally {
          scope.closed = true;
        }
      });
    } catch (error) {
      throw databaseError(error);
    }
  }

  class Session extends PgSession<PgRemoteQueryResultHKT, Schema, Tables> {
    constructor(private readonly scope?: Scope) {
      super(dialect);
    }

    override prepareQuery<T extends PreparedQueryConfig>(
      query: WorkerQuery,
      fields: SelectedFieldsOrdered | undefined,
      _name: string | undefined,
      arrayMode: boolean,
      mapper?: (rows: unknown[][]) => T["execute"],
    ) {
      return new WorkerPreparedQuery<T>(
        async (source, values, method) => {
          const run = async (scope: Scope) => {
            if (scope.closed) throw new Error("Transaction already closed");
            if (scope.failure) throw scope.failure;
            try {
              const params = values.map((value, i) => bind(value, query.columns?.get(i)));
              const rows = await execute(
                storage.sql,
                source,
                params,
                fields,
                method === "all",
                scope,
                !!this.scope,
                hooks,
              );
              return { rows };
            } catch (error) {
              scope.failure = databaseError(error);
              throw scope.failure;
            }
          };
          if (this.scope) return run(this.scope);
          if (/^\s*\(?select\b/i.test(source) && !/\binventory_numbering_advance\b/i.test(source)) {
            return run({
              now: timestamp(new Date()),
              readOnly: true,
              written: false,
              closed: false,
            });
          }
          return atomic(undefined, run);
        },
        query.sql,
        query.params,
        query.typings,
        new NoopLogger(),
        new NoopCache(),
        undefined,
        undefined,
        fields,
        arrayMode,
        mapper,
      );
    }

    override transaction<T>(
      callback: (tx: Transaction) => Promise<T>,
      config?: PgTransactionConfig,
    ): Promise<T> {
      return atomic(
        this.scope,
        (scope) => callback(new WorkerTransaction(new Session(scope))),
        config,
      );
    }
  }

  class WorkerTransaction extends PgProxyTransaction<Schema, Tables> {
    constructor(private readonly driver: Session) {
      super(dialect, driver, relations);
    }

    override transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
      return this.driver.transaction(callback);
    }
  }

  // Database also describes Bun's pool ($client). No native client exists in
  // Workers. The query builders, raw rows and transaction interface are shared.
  return new PgRemoteDatabase<Schema>(dialect, new Session(), relations) as unknown as Database;
}
