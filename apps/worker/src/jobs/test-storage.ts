import { Database } from "bun:sqlite";
import type { JobStorage } from "./scheduler";

export function testStorage(
  time = Date.parse("2026-03-02T12:00:00Z"),
  db = new Database(":memory:", { strict: true }),
) {
  let alarm: number | null = null;
  const storage: JobStorage = {
    sql: {
      exec<Row>(query: string, ...args: (string | number | null)[]) {
        const rows = db.query<Row, typeof args>(query).all(...args);
        return { toArray: () => rows };
      },
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(at) {
      alarm = at;
    },
    async deleteAlarm() {
      alarm = null;
    },
  };
  return {
    db,
    storage,
    now: () => time,
    next: () => alarm,
    advance(milliseconds: number) {
      time += milliseconds;
    },
    fire() {
      if (alarm === null) throw new Error("No alarm was scheduled");
      time = Math.max(time, alarm);
      alarm = null;
    },
  };
}
