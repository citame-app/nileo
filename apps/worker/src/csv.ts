import type { CsvStream } from "../../api/src/csv";

// A writer waiting for a network reader inside storage.transaction would
// leave both blocked by workerd's output gate. Save bounded chunks of one
// consistent snapshot in the salon until the client consumes or cancels it.
export function csvStream(sql: SqlStorage): CsvStream {
  return (produce) => {
    const id = crypto.randomUUID();
    let count = 0;
    let next = 0;
    const remove = () => {
      sql.exec("DELETE FROM _nileo_csv WHERE download=?", id);
    };
    return new ReadableStream<Uint8Array>({
      async start() {
        const expires = Date.now() + 15 * 60_000;
        await produce(async (chunk) => {
          for (let offset = 0; offset < chunk.byteLength; offset += 256 * 1024) {
            const data = chunk.slice(offset, offset + 256 * 1024);
            sql.exec(
              "INSERT INTO _nileo_csv(download, part, expires, data) VALUES (?,?,?,?)",
              id,
              count++,
              expires,
              data.buffer,
            );
          }
        });
      },
      pull(controller) {
        if (next === count) {
          controller.close();
          return;
        }
        const { data } = sql
          .exec<{ data: ArrayBuffer }>(
            "DELETE FROM _nileo_csv WHERE download=? AND part=? RETURNING data",
            id,
            next++,
          )
          .one();
        controller.enqueue(new Uint8Array(data));
      },
      cancel: remove,
    });
  };
}
