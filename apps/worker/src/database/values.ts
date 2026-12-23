import { getTableColumns, is, Param, type QueryWithTypings, SQL } from "drizzle-orm";
import { CasingCache } from "drizzle-orm/casing";
import {
  PgArray,
  PgBoolean,
  PgColumn,
  PgDate,
  PgDateString,
  PgDialect,
  type PgInsertConfig,
  PgReal,
  PgTime,
  PgTimestamp,
  PgTimestampString,
  PgUUID,
  type SelectedFieldsOrdered,
} from "drizzle-orm/pg-core";
import { constraintError, type Statement, type Value } from "./storage";
import { calendarDate, timestamp } from "./time";

export interface WorkerQuery extends QueryWithTypings {
  columns?: Map<number, PgColumn>;
}

// Drizzle erases the difference between a text parameter and a PostgreSQL array
// literal at prepare time. Retain the column without changing the shared schema.
export class WorkerDialect extends PgDialect {
  private readonly names = new CasingCache("snake_case");

  constructor() {
    super({ casing: "snake_case" });
  }

  // PostgreSQL DEFAULT now() is stable throughout a transaction. SQLite's
  // default clock advances between INSERTs. Emit the declared expression so
  // it receives the same bound transaction time as an explicit now().
  override buildInsertQuery(config: PgInsertConfig) {
    if (!Array.isArray(config.values)) return super.buildInsertQuery(config);
    const defaults = Object.entries(getTableColumns(config.table)).flatMap(([key, column]) => {
      const value = column.default;
      return is(value, SQL) && this.sqlToQuery(value).sql === "now()" ? [{ key, value }] : [];
    });
    if (!defaults.length) return super.buildInsertQuery(config);
    const values = config.values.map((row) => {
      const copy = { ...row };
      for (const { key, value } of defaults) {
        const entry = row[key];
        if (entry === undefined || (is(entry, Param) && entry.value === undefined))
          copy[key] = value;
      }
      return copy;
    });
    return super.buildInsertQuery({ ...config, values });
  }

  override sqlToQuery(sql: SQL, invokeSource?: "indexes"): WorkerQuery {
    const columns = new Map<number, PgColumn>();
    const paramStartIndex = { value: 0 };
    const query = sql.toQuery({
      casing: this.names,
      escapeName: this.escapeName,
      escapeParam: this.escapeParam,
      escapeString: this.escapeString,
      invokeSource,
      paramStartIndex,
      prepareTyping: (encoder) => {
        if (is(encoder, PgColumn)) columns.set(paramStartIndex.value, encoder);
        return this.prepareTyping(encoder);
      },
    });
    query.params.forEach((value, index) => {
      if (is(value, Param) && is(value.encoder, PgColumn)) columns.set(index, value.encoder);
    });
    return { ...query, columns };
  }
}

// The shared schema only uses one-dimensional text, UUID and integer arrays.
// Drizzle quotes strings and escapes quotes/backslashes like JSON, but leaves
// literal control characters untouched.
export function arrayJson(value: string) {
  if (!value.startsWith("{") || !value.endsWith("}")) throw new Error("Invalid PostgreSQL array");
  const items = value.slice(1, -1).replace(/\p{Cc}/gu, (c) => JSON.stringify(c).slice(1, -1));
  return JSON.stringify(JSON.parse(`[${items}]`));
}

export function checkText(value: string) {
  if (value.includes("\0") || /[\ud800-\udfff]/u.test(value))
    throw constraintError("22021", "Invalid PostgreSQL text encoding");
}

export function checkJsonText(value: string) {
  if (!value.includes("\\u")) return;
  // JSON.parse drops earlier duplicate keys. PostgreSQL checks every escape.
  const decoded = value.replace(/\\\\|\\u([\da-fA-F]{4})/g, (escape, hex: string | undefined) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : escape,
  );
  checkText(decoded);
}

export function bind(value: unknown, column?: PgColumn): Value {
  if (value === null || value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
  }
  if (value instanceof Date) return timestamp(value);
  switch (typeof value) {
    case "string":
      checkText(value);
      if (is(column, PgArray))
        return arrayJson(is(column.baseColumn, PgUUID) ? value.toLowerCase() : value);
      if (column?.getSQLType() === "jsonb") checkJsonText(value);
      if (is(column, PgDateString)) return calendarDate(value);
      if (is(column, PgDate)) return calendarDate(value.slice(0, 10));
      if (is(column, PgTimestamp) || is(column, PgTimestampString)) return timestamp(value);
      if (is(column, PgTime) && /^\d\d:\d\d$/.test(value)) return `${value}:00`;
      if (is(column, PgUUID)) return value.toLowerCase();
      return value;
    case "boolean":
      return Number(value);
    case "bigint":
      if (!Number.isSafeInteger(Number(value))) throw new RangeError("Unsafe SQLite integer");
      return Number(value);
    case "number":
      if (is(column, PgReal)) {
        const stored = Math.fround(value);
        if (!Number.isFinite(stored) || (value !== 0 && stored === 0))
          throw constraintError("22003", "Coordinate outside the supported range");
      }
      if (!Number.isFinite(value)) throw new RangeError("Non-finite SQLite parameter");
      if (Number.isInteger(value) && !Number.isSafeInteger(value))
        throw new RangeError("Unsafe SQLite integer");
      return value;
    case "object": {
      const json = JSON.stringify(value);
      checkJsonText(json);
      return json;
    }
    default:
      throw new TypeError("Unsupported SQLite parameter");
  }
}

const expressionBooleans = new Set([
  "canShare",
  "customerComment",
  "emailEditable",
  "hasHeaderImage",
  "internalNote",
  "interrupted",
  "logoPresent",
  "paymentInProgress",
  "pricePending",
  "canEmail",
  "hasVisitCheckout",
  "eligible",
  "enabled",
]);
const rawBooleans = new Set([
  "ok",
  "locked",
  "changed",
  "is_item_row",
  "refundReview",
  "email_allowed",
  "sms_allowed",
  "membership",
]);
const rawJson = new Set([
  "service_names",
  "services",
  "rows",
  "groups",
  "frequency",
  "payload",
  "birthday",
]);

function decode(
  value: Value,
  name: string,
  selected: SelectedFieldsOrdered[number] | undefined,
  formattedTime: boolean,
): unknown {
  if (value === null) return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (selected) {
    const { field, path } = selected;
    if (is(field, PgBoolean)) return Boolean(value);
    if (is(field, PgColumn)) {
      // Match Bun.SQL's decoded value. Drizzle handles a second layer on legacy JSONB rows.
      if (typeof value === "string" && (is(field, PgArray) || field.getSQLType() === "jsonb"))
        return JSON.parse(value);
      return value;
    }
    const key = path.at(-1)!;
    if (typeof value === "number" && (expressionBooleans.has(key) || /^exists\s*\(/i.test(name)))
      return Boolean(value);
    if (typeof value === "string" && (key === "groupNames" || key === "emailLayout"))
      return JSON.parse(value);
    return value;
  }
  if (rawBooleans.has(name)) return Boolean(value);
  if (typeof value === "string" && rawJson.has(name)) return JSON.parse(value);
  if (
    !formattedTime &&
    typeof value === "string" &&
    /(?:_at|At)$/.test(name) &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value)
  )
    return new Date(value);
  return value;
}

export function readRows(
  cursor: Statement,
  fields: SelectedFieldsOrdered | undefined,
  arrays: boolean,
  formattedTime: boolean,
) {
  const names = cursor.columnNames;
  const rows = [];
  for (const raw of cursor.raw()) {
    const values = raw.map((value, i) => decode(value, names[i]!, fields?.[i], formattedTime));
    rows.push(arrays ? values : Object.fromEntries(names.map((name, i) => [name, values[i]])));
  }
  return rows;
}
