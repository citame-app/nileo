import { type Job, type JobStorage, RETRY_MS } from "./scheduler";

type Message = { id: string; attempts: number; next_at: number };

export function b2bOutbox(
  sql: JobStorage["sql"],
  now: () => number,
  send: (id: string) => Promise<void>,
): Job {
  // Keep the working set small. Both enqueue and receipt removal commit with the fiscal write.
  sql.exec(`create table if not exists _nileo_b2b_pending(
    id text primary key references fiscal_b2b(message_id) on delete cascade,
    reference text not null, seq integer not null,
    attempts integer not null default 0, next_at integer not null default 0)`);
  sql.exec("create index if not exists _nileo_b2b_due on _nileo_b2b_pending(next_at,seq)");
  sql.exec("create index if not exists _nileo_b2b_order on _nileo_b2b_pending(reference,seq)");
  sql.exec(`create trigger if not exists _nileo_b2b_ack after insert on fiscal_b2b_receipt
    begin delete from _nileo_b2b_pending where id=new.message_id; end`);
  if (
    !sql
      .exec("select 1 from sqlite_master where type='trigger' and name='_nileo_b2b_enqueue'")
      .toArray().length
  ) {
    sql.exec(`insert or ignore into _nileo_b2b_pending(id,reference,seq)
      select b.message_id,b.reference,b.seq from fiscal_b2b b
      left join fiscal_b2b_receipt r using(message_id)
      where b.direction='out' and r.message_id is null`);
    sql.exec(`create trigger _nileo_b2b_enqueue after insert on fiscal_b2b when new.direction='out'
      begin insert into _nileo_b2b_pending(id,reference,seq) values(new.message_id,new.reference,new.seq); end`);
  }

  const pending = (limit: number) =>
    sql
      .exec<Message>(
        `
    select id,attempts,next_at from _nileo_b2b_pending a
    where not exists(select 1 from _nileo_b2b_pending b where b.reference=a.reference and b.seq<a.seq)
    order by next_at,seq limit ?`,
        limit,
      )
      .toArray();
  return {
    next() {
      const [row] = pending(1);
      return row ? { key: JSON.stringify([row.id, row.attempts]), at: row.next_at } : null;
    },
    async run() {
      const time = now();
      const batch = pending(10).filter((row) => row.next_at <= time);
      await Promise.all(
        batch.map(async ({ id, attempts }) => {
          // A missing response must retry with the same message id, even after an eviction.
          sql.exec(
            "update _nileo_b2b_pending set attempts=attempts+1,next_at=? where id=?",
            time + (RETRY_MS[attempts] ?? 3_600_000),
            id,
          );
          await send(id).catch(() => console.error("salon B2B delivery failed"));
        }),
      );
    },
  };
}
