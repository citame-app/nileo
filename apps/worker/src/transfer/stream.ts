import {
  acceptPage,
  check,
  makePage,
  manifest,
  object,
  start,
  tables,
  verifySeal,
  type Frame,
  type Identity,
  type Manifest,
  type Progress,
  type Row,
  type Seal,
} from "./format";

export type Sink = (frame: Frame) => Promise<void>;
export type Transport = (request: Record<string, unknown>) => Promise<unknown>;
export type Snapshot = { manifest: Manifest; seal: Seal };

export async function produce(
  m: Manifest,
  read: (table: string) => AsyncIterable<Row[]>,
  emit: Sink,
): Promise<Snapshot> {
  let progress = await start(m);
  await emit(m);
  for (const table of tables) {
    if (!m.counts[table]) continue;
    for await (const rows of read(table)) {
      const result = await makePage(m, progress, table, rows);
      await emit(result.page);
      progress = result.progress;
    }
  }
  const seal = verifySeal(progress, {
    kind: "seal",
    pages: progress.index,
    digest: progress.digest,
  });
  await emit(seal);
  return { manifest: m, seal };
}

export async function consume(input: AsyncIterable<unknown>, emit?: Sink): Promise<Snapshot> {
  let m: Manifest | undefined;
  let progress: Progress | undefined;
  let seal: Seal | undefined;
  for await (const raw of input) {
    check(!seal, "trailing_data");
    if (!m || !progress) {
      m = manifest(raw);
      progress = await start(m);
      await emit?.(m);
    } else if (object(raw).kind === "page") {
      const result = await acceptPage(m, progress, raw);
      await emit?.(result.page);
      progress = result.progress;
    } else {
      seal = verifySeal(progress, raw);
    }
  }
  check(m && seal, "incomplete_transfer");
  await emit?.(seal);
  return { manifest: m, seal };
}

export async function exportSqlite(call: Transport, identity: Identity, emit: Sink) {
  const m = manifest(await call({ op: "begin-export" }));
  check(
    m.source === "sqlite" && m.salonId === identity.salonId && m.generation === identity.generation,
    "identity_changed",
  );
  return produce(
    m,
    async function* (table) {
      let after: number | null = null;
      let count = 0;
      while (count < m.counts[table]!) {
        const reply = object(await call({ op: "read", id: m.id, table, after }));
        check(
          typeof reply.after === "number" &&
            Number.isSafeInteger(reply.after) &&
            (after === null || reply.after > after),
          "invalid_cursor",
        );
        check(Array.isArray(reply.rows), "invalid_page");
        yield reply.rows;
        count += reply.rows.length;
        after = reply.after;
      }
    },
    emit,
  );
}

export async function importSqlite(call: Transport, input: AsyncIterable<unknown>) {
  let id = "";
  let resume = 0;
  let previousDigest: unknown;
  return consume(input, async (frame) => {
    if (frame.kind === "manifest") {
      id = frame.id;
      const status = object(await call({ op: "begin-import", manifest: frame }));
      check(
        status.id === id &&
          (status.phase === "import" || status.phase === "ready") &&
          typeof status.index === "number" &&
          Number.isSafeInteger(status.index) &&
          status.index >= 0,
        "invalid_checkpoint",
      );
      resume = status.index;
      previousDigest = status.digest;
      if (!resume) check(previousDigest === (await start(frame)).digest, "invalid_checkpoint");
    } else if (frame.kind === "page") {
      if (frame.index < resume) {
        if (frame.index + 1 === resume)
          check(frame.digest === previousDigest, "invalid_checkpoint");
        return;
      }
      const result = object(await call({ op: "write", id, page: frame }));
      check(
        result.index === frame.index + 1 && result.digest === frame.digest,
        "invalid_checkpoint",
      );
    } else {
      check(resume <= frame.pages, "invalid_checkpoint");
      const result = object(await call({ op: "finish", id, seal: frame }));
      check(result.phase === "ready" && result.digest === frame.digest, "invalid_checkpoint");
    }
  });
}
