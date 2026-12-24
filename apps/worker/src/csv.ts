import type { CsvStream } from "../../api/src/csv";
import type { Sql } from "./schema";

const chunkBytes = 256 * 1024;

// A writer waiting for a network reader inside storage.transaction would
// leave both blocked by workerd's output gate. Save bounded chunks of one
// consistent snapshot in the salon until the client consumes or cancels it.
export function csvStream(sql: Sql): CsvStream {
  return (produce) => {
    const id = crypto.randomUUID();
    let count = 0;
    let next = 0;
    let cancelled = false;
    const remove = () => {
      sql.exec("DELETE FROM _nileo_csv WHERE download=?", id);
    };
    return new ReadableStream<Uint8Array>({
      async start() {
        const expires = Date.now() + 15 * 60_000;
        try {
          await produce(async (chunk) => {
            if (cancelled) throw new Error("CSV export cancelled");
            for (let offset = 0; offset < chunk.byteLength; offset += chunkBytes) {
              const data = new Uint8Array(chunk.subarray(offset, offset + chunkBytes));
              sql.exec(
                "INSERT INTO _nileo_csv(download, part, expires, data) VALUES (?,?,?,?)",
                id,
                count++,
                expires,
                data.buffer,
              );
            }
          });
        } catch (error) {
          remove();
          if (!cancelled) throw error;
        }
      },
      pull(controller) {
        if (next === count) {
          controller.close();
          return;
        }
        const [row] = sql.exec(
          "DELETE FROM _nileo_csv WHERE download=? AND part=? RETURNING data",
          id,
          next++,
        );
        const data = row?.data;
        if (!(data instanceof ArrayBuffer || data instanceof Uint8Array))
          throw new Error("CSV download expired");
        controller.enqueue(new Uint8Array(data));
      },
      cancel() {
        cancelled = true;
        remove();
      },
    });
  };
}
