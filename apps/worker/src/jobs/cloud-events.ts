import type { Database } from "@sob/db";
import { publishVisitChange } from "../../../api/src/integrations/cloud-events";
import { type Job, type JobStorage, RETRY_MS } from "./scheduler";

type Change = { id: string; version: number; hash: string; due: number; attempts: number };

/** A failed callback must not delay unrelated visits or a newer version of the same visit. */
export function cloudEvents(
  sql: JobStorage["sql"],
  db: Database,
  request: typeof fetch,
  now: () => number,
): Job {
  sql.exec(`CREATE TABLE IF NOT EXISTS _nileo_cloud_retry(
    id TEXT PRIMARY KEY REFERENCES cloud_visit(appointment_id) ON DELETE CASCADE,
    version INTEGER NOT NULL, attempts INTEGER NOT NULL, next_at INTEGER
  )`);
  const changes = (limit: number) =>
    sql
      .exec<Change>(
        `
      with changes as (
        select a.id, v.delivered, k.key_hash as hash, coalesce(
          (select sum(part.version) from appointment_visit_part vp
           join appointment part on part.id=vp.appointment_id where vp.visit_id=a.id), a.version
        ) as version
        from cloud_visit v join appointment a on a.id=v.appointment_id
        join integration_api_key k on k.id=v.key_id join "user" u on u.id=k.created_by
        where k.cloud and k.revoked_at is null and u.role='owner'
      )
      select c.id,c.version,c.hash,coalesce(r.next_at,0) as due,coalesce(r.attempts,0) as attempts
      from changes c left join _nileo_cloud_retry r on r.id=c.id and r.version=c.version
      where c.version>c.delivered and (r.id is null or r.next_at is not null)
      order by due,c.id limit ?`,
        limit,
      )
      .toArray();

  async function publish(row: Change) {
    const attempt = row.attempts + 1;
    const delay = RETRY_MS[row.attempts];
    // Reserve the attempt before sending so a lost response also consumes the retry budget.
    sql.exec(
      `insert into _nileo_cloud_retry(id,version,attempts,next_at) values(?,?,?,?)
      on conflict(id) do update set version=excluded.version,attempts=excluded.attempts,next_at=excluded.next_at`,
      row.id,
      row.version,
      attempt,
      delay === undefined ? null : now() + delay,
    );
    const sent = await publishVisitChange(db, row, request).catch(() => false);
    if (sent)
      sql.exec(
        "delete from _nileo_cloud_retry where id=? and version=? and attempts=?",
        row.id,
        row.version,
        attempt,
      );
    else if (delay === undefined) console.error("salon cloud event exhausted its retries");
  }

  return {
    next() {
      const [row] = changes(1);
      return row ? { key: JSON.stringify([row.id, row.version, row.attempts]), at: row.due } : null;
    },
    async run() {
      const time = now();
      await Promise.all(
        changes(10)
          .filter((row) => row.due <= time)
          .map(publish),
      );
    },
  };
}
