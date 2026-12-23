import { emailDeliveryProviderSchema } from "@sob/contracts";
import { columnTypes, schemaVersion } from "../schema";
import { schemaDigest, sourceLedgerSha256 } from "../schema/generated";

export type Identity = { salonId: string; generation: string };
export type Value = string | number | null;
export type Row = Value[];
export type Counts = Record<string, number>;
export type Inventory = { counts: Counts; sequences: Counts; cursor: number };
export type Manifest = Identity &
  Inventory & {
    kind: "manifest";
    version: 1;
    schemaVersion: number;
    schemaHash: string;
    ledgerHash: string;
    id: string;
    source: "postgres" | "sqlite";
    createdAt: string;
  };
export type Page = { kind: "page"; index: number; table: string; rows: Row[]; digest: string };
export type Seal = { kind: "seal"; pages: number; digest: string };
export type Frame = Manifest | Page | Seal;
export type Progress = { index: number; tableIndex: number; offset: number; digest: string };

export const tables = Object.keys(columnTypes).sort();
export const columns = Object.fromEntries(
  tables.map((table) => [table, Object.keys(columnTypes[table]!).sort()]),
);
export const sequences = [
  ["fiscal_b2b", "seq"],
  ["purchase_order", "number"],
  ["service_price_history", "id"],
  ["stock_movement", "ledger_position"],
  ["stock_receipt", "number"],
  ["stock_take", "number"],
  ["sync_change", "seq"],
] as const;
export const sequenceNames = sequences.map(([table, column]) => `${table}_${column}_seq`);
export const pageRows = 256;
export const pageBytes = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const generation = /^[A-Za-z0-9_-]{1,100}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

export class TransferError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function check(ok: unknown, code = "invalid_transfer"): asserts ok {
  if (!ok) throw new TransferError(code);
}

export function object(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function checkWorkerSender(settings: unknown) {
  check(typeof settings === "string", "invalid_email_settings");
  let value: unknown;
  try {
    value = JSON.parse(settings);
    if (typeof value === "string") value = JSON.parse(value);
  } catch {
    throw new TransferError("invalid_email_settings");
  }
  const parsed = emailDeliveryProviderSchema.safeParse(value);
  check(parsed.success, "invalid_email_settings");
  const { provider } = parsed.data;
  check(provider !== "smtp" && provider !== "gmail", "unsupported_email_provider");
}

export function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function quote(name: string) {
  return `"${name.replaceAll('"', '""')}"`;
}

export function encodedSize(value: unknown) {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export function decodeUtf8(bytes: ArrayBuffer | Uint8Array) {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new TransferError("invalid_text");
  }
}

export function archiveTimestamp(value: string) {
  return value.replace(/(\.\d{3})000Z$/, "$1Z");
}

export async function hash(value: unknown) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readCounts(raw: unknown, keys: string[]) {
  const values = object(raw);
  check(Object.keys(values).length === keys.length, "schema_mismatch");
  const counts: Counts = {};
  for (const key of keys) {
    const n = values[key];
    check(integer(n), "invalid_count");
    counts[key] = n;
  }
  return counts;
}

export function validateIdentity(identity: Identity) {
  check(
    typeof identity.salonId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(identity.salonId),
    "invalid_salon",
  );
  check(
    typeof identity.generation === "string" && generation.test(identity.generation),
    "invalid_generation",
  );
}

export function manifest(raw: unknown): Manifest {
  const m = object(raw);
  check(m.kind === "manifest" && m.version === 1, "unsupported_version");
  check(
    m.schemaVersion === schemaVersion &&
      m.schemaHash === schemaDigest &&
      m.ledgerHash === sourceLedgerSha256,
    "schema_mismatch",
  );
  check(typeof m.id === "string" && uuid.test(m.id));
  check(m.source === "postgres" || m.source === "sqlite");
  check(typeof m.salonId === "string" && typeof m.generation === "string");
  check(typeof m.createdAt === "string");
  validateText("timestamptz", m.createdAt);
  validateIdentity({ salonId: m.salonId, generation: m.generation });
  const counts = readCounts(m.counts, tables);
  const counters = readCounts(m.sequences, sequenceNames);
  check(integer(m.cursor) && m.cursor <= counters.sync_change_seq_seq!, "invalid_cursor");
  for (const [table, column] of sequences) {
    const maximum = column === "number" ? 2147483647 : Number.MAX_SAFE_INTEGER;
    check(counters[`${table}_${column}_seq`]! < maximum, "sequence_exhausted");
  }
  return {
    kind: "manifest",
    version: 1,
    schemaVersion,
    schemaHash: m.schemaHash,
    ledgerHash: m.ledgerHash,
    id: m.id,
    source: m.source,
    salonId: m.salonId,
    generation: m.generation,
    createdAt: m.createdAt,
    counts,
    sequences: counters,
    cursor: m.cursor,
  };
}

export function createManifest(
  identity: Identity,
  source: Manifest["source"],
  inventory: Inventory,
) {
  return manifest({
    ...identity,
    source,
    kind: "manifest",
    version: 1,
    schemaVersion,
    schemaHash: schemaDigest,
    ledgerHash: sourceLedgerSha256,
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ...inventory,
  });
}

export function checkDestination(m: Manifest, target: Identity) {
  validateIdentity(target);
  check(m.salonId === target.salonId, "wrong_salon");
  check(
    target.generation !== m.generation && target.generation !== "initial",
    "fresh_generation_required",
  );
}

export function checkInventory(m: Manifest, actual: Inventory) {
  for (const t of tables) check(m.counts[t] === actual.counts[t], "count_mismatch");
  for (const s of sequenceNames) check(m.sequences[s] === actual.sequences[s], "sequence_mismatch");
  check(m.cursor === actual.cursor, "invalid_cursor");
}

export function checkEmpty(actual: Inventory, seeds: Record<string, unknown>[]) {
  for (const t of tables) {
    if (t !== "counter_payment_method") check(actual.counts[t] === 0, "target_not_empty");
  }
  for (const s of sequenceNames) check(actual.sequences[s] === 0, "target_not_empty");
  if (!seeds.length) return;
  check(seeds.length === 2, "target_not_empty");
  for (const [i, row] of seeds.entries()) {
    check(
      row.id === `01900000-0000-7000-8000-00000000000${i + 1}` &&
        row.builtin === (i === 0 ? "cash" : "external_card") &&
        row.kind === (i === 0 ? "cash" : "card") &&
        row.name === null &&
        row.position === i &&
        row.enabled === 1 &&
        row.terminal_secret === null &&
        row.terminal_url === null &&
        row.created_at === row.updated_at,
      "target_not_empty",
    );
  }
}

function validateUnicode(value: string) {
  check(!value.includes("\0") && !/\p{Surrogate}/u.test(value), "invalid_text");
}

function validateDecimal(value: string, type: "numeric" | "jsonb" | "_int4") {
  const parts = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  check(parts && (type !== "numeric" || !parts[3]), "invalid_decimal");
  const whole = parts[1]!;
  const fraction = parts[2] ?? "";
  const exponent = Number(parts[3] ?? 0);
  const first = (whole + fraction).search(/[1-9]/);
  const scale = fraction.length - exponent;
  // PostgreSQL uses numeric for JSON numbers too, including the original scale.
  check(
    exponent <= 1_073_741_823 &&
      scale <= 16_383 &&
      (first < 0 || whole.length - first + exponent <= 131_072),
    "invalid_decimal",
  );
  if (type === "_int4") check(scale <= 0, "unsafe_integer");
}

function validateJsonScalars(value: string, type: "jsonb" | "_int4") {
  // JSON.parse has checked syntax. Inspect the original tokens before duplicate
  // keys or a conversion to double can hide values PostgreSQL rejects.
  const tokens = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const [token] of value.matchAll(tokens)) {
    if (token.startsWith('"')) {
      if (token.includes("\\u")) validateUnicode(JSON.parse(token));
    } else validateDecimal(token, type);
  }
}

function validateText(type: string, value: string) {
  validateUnicode(value);
  switch (type) {
    case "uuid":
      check(uuid.test(value), "invalid_uuid");
      break;
    case "numeric":
      validateDecimal(value, type);
      break;
    case "timestamptz": {
      const ms = value.slice(0, 19) + "." + value.slice(20, -1).padEnd(3, "0").slice(0, 3) + "Z";
      check(
        iso.test(value) &&
          !value.startsWith("0000") &&
          Number.isFinite(Date.parse(ms)) &&
          new Date(ms).toISOString() === ms,
        "invalid_timestamp",
      );
      break;
    }
    case "date":
      check(
        /^\d{4}-\d{2}-\d{2}$/.test(value) &&
          !value.startsWith("0000") &&
          Number.isFinite(Date.parse(value)) &&
          new Date(value).toISOString().startsWith(value),
        "invalid_date",
      );
      break;
    case "time":
      check(
        value === "24:00:00" || /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value),
        "invalid_time",
      );
      break;
    case "bytea":
      check(value.length % 4 === 0 && btoa(atob(value)) === value, "invalid_blob");
      break;
    case "jsonb":
    case "_uuid":
    case "_text":
    case "_int4": {
      const parsed: unknown = JSON.parse(value);
      if (type !== "jsonb") {
        check(Array.isArray(parsed), "invalid_array");
        for (const item of parsed) validateValue(type.slice(1), item);
      }
      if (type === "jsonb" || type === "_int4") validateJsonScalars(value, type);
    }
  }
}

function validateValue(type: string, v: unknown): asserts v is Value {
  if (v === null) return;
  if (type === "bool") return check(v === 0 || v === 1, "invalid_boolean");
  if (type === "float4") {
    check(typeof v === "number", "invalid_float");
    const stored = Math.fround(v);
    return check(Number.isFinite(stored) && (v === 0 || stored !== 0), "invalid_float");
  }
  if (type === "int2" || type === "int4" || type === "int8") {
    const max = type === "int2" ? 32767 : type === "int4" ? 2147483647 : Number.MAX_SAFE_INTEGER;
    return check(
      typeof v === "number" && Number.isSafeInteger(v) && v >= -max - 1 && v <= max,
      "unsafe_integer",
    );
  }
  check(typeof v === "string", "invalid_text");
  validateText(type, v);
}

export function validateRows(table: string, raw: unknown): asserts raw is Row[] {
  check(
    tables.includes(table) && Array.isArray(raw) && raw.length > 0 && raw.length <= pageRows,
    "invalid_page",
  );
  const names = columns[table]!;
  for (const row of raw) {
    check(Array.isArray(row) && row.length === names.length, "invalid_row");
    for (const [i, name] of names.entries()) validateValue(columnTypes[table]![name]!, row[i]);
  }
  check(encodedSize(raw) <= pageBytes, "page_too_large");
}

function nextTable(m: Manifest, tableIndex: number) {
  while (tableIndex < tables.length && m.counts[tables[tableIndex]!] === 0) tableIndex++;
  return tableIndex;
}

export async function start(m: Manifest): Promise<Progress> {
  return { index: 0, tableIndex: nextTable(m, 0), offset: 0, digest: await hash(m) };
}

export async function makePage(m: Manifest, p: Progress, table: string, rows: unknown) {
  check(table === tables[p.tableIndex], "unexpected_page");
  validateRows(table, rows);
  const offset = p.offset + rows.length;
  check(offset <= m.counts[table]!, "count_mismatch");
  const digest = await hash([p.digest, p.index, table, rows]);
  const done = offset === m.counts[table];
  const progress: Progress = {
    digest,
    index: p.index + 1,
    tableIndex: done ? nextTable(m, p.tableIndex + 1) : p.tableIndex,
    offset: done ? 0 : offset,
  };
  const page: Page = { kind: "page", table, rows, index: p.index, digest };
  return { page, progress };
}

export async function acceptPage(m: Manifest, p: Progress, raw: unknown) {
  const value = object(raw);
  check(
    value.kind === "page" && value.index === p.index && typeof value.table === "string",
    "unexpected_page",
  );
  const result = await makePage(m, p, value.table, value.rows);
  check(result.page.digest === value.digest, "digest_mismatch");
  return result;
}

export function verifySeal(p: Progress, raw: unknown): Seal {
  const seal = object(raw);
  check(
    p.tableIndex === tables.length &&
      seal.kind === "seal" &&
      seal.pages === p.index &&
      seal.digest === p.digest,
    "incomplete_transfer",
  );
  return { kind: "seal", pages: p.index, digest: p.digest };
}
