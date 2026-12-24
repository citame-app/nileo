import type { Database } from "@sob/db";
import type { Tx } from "./tx";

type Cell = string | number | boolean | null;

const csvRow = (values: Cell[]) =>
  `${values
    .map((value) => {
      const text = value === null ? "" : String(value);
      const guarded = typeof value === "string" && /^(?:\s*[=+@-]|[\t\r\n])/.test(text);
      return `"${guarded ? "'" : ""}${text.replaceAll('"', '""')}"`;
    })
    .join(",")}\r\n`;

type Produce = (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>;
export type CsvStream = (produce: Produce) => ReadableStream<Uint8Array>;
const transports = new WeakMap<Database, CsvStream>();

export function registerCsvStream(db: Database, stream: CsvStream) {
  transports.set(db, stream);
}

/** Stream ordered batches from one read-only snapshot with backpressure. */
export function streamCsv<Row>(
  db: Database,
  options: {
    filename: string;
    headOnly: boolean;
    columns: string[];
    readBatch: (tx: Tx, cursor: NoInfer<Row> | undefined, limit: number) => Promise<Row[]>;
    cells: (row: Row) => Cell[];
  },
) {
  const headers = {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${options.filename}"`,
    "Cache-Control": "private, no-store",
  };
  if (options.headOnly) return new Response(null, { headers });

  const encoder = new TextEncoder();
  const stream = transports.get(db) ?? download;
  const readable = stream((emit) => {
    const write = (text: string) => emit(encoder.encode(text));
    return db.transaction(
      async (tx) => {
        await write(`\uFEFF${csvRow(options.columns)}`);
        let cursor: Row | undefined;
        for (;;) {
          const rows = await options.readBatch(tx, cursor, 500);
          if (!rows.length) break;
          await write(rows.map((row) => csvRow(options.cells(row))).join(""));
          cursor = rows.at(-1);
        }
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  });
  return new Response(readable, { headers });
}

function download(produce: Produce) {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const write = async (chunk: Uint8Array) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        writer.write(chunk),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("CSV download stalled")), 30_000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };

  void produce(write)
    .then(() => writer.close())
    .catch(() => writer.abort(new Error("CSV export interrupted")).catch(() => {}));

  return readable;
}
