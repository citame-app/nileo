export type Value = string | number | ArrayBuffer | null;

export interface Statement {
  columnNames: string[];
  raw(): Iterable<Value[]>;
}

export interface WorkerSql {
  exec(query: string, ...bindings: Value[]): Statement;
}

export interface WorkerStorage<Sql extends WorkerSql> {
  readonly sql: Sql;
  transaction<T>(callback: () => Promise<T>): Promise<T>;
}

export interface ConstraintHooks<Sql extends WorkerSql> {
  setTransactionSetting(sql: Sql, key: string, value: string): void;
  flushConstraints(sql: Sql, name: string): void;
}

export function constraintError(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message, { cause }), { code });
}

export function databaseError(error: unknown) {
  if (!(error instanceof Error) || ("code" in error && /^[A-Z0-9]{5}$/.test(String(error.code))))
    return error;
  const message = error.message;
  const trigger = message.match(/\b(23P01|23514|23503|23505|23502|PT409)\b(?:\s+([a-z_]+))?/);
  if (trigger)
    return Object.assign(constraintError(trigger[1]!, message, error), { constraint: trigger[2] });
  const errors = [
    [/UNIQUE constraint failed|SQLITE_CONSTRAINT_(?:PRIMARYKEY|UNIQUE)/i, "23505"],
    [/FOREIGN KEY constraint failed|SQLITE_CONSTRAINT_FOREIGNKEY/i, "23503"],
    [/NOT NULL constraint failed|SQLITE_CONSTRAINT_NOTNULL/i, "23502"],
    [/CHECK constraint failed|SQLITE_CONSTRAINT_CHECK/i, "23514"],
    [/SQLITE_BUSY|SQLITE_LOCKED/i, "55P03"],
  ] as const;
  const match = errors.find(([pattern]) => pattern.test(message));
  return match ? constraintError(match[1], message, error) : error;
}
