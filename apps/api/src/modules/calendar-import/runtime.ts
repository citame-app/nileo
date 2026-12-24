import type { Database } from "@sob/db";
import { rootLogger } from "../../observability/logger";
import { refreshDueCalendars } from "./service";

/** Refreshes staff members' imported calendars; each one is read about every 15 minutes. */
export function startCalendarImport(db: Database, secret: string) {
  let stopped = false;
  let running: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    if (stopped) return;
    const now = () => new Date();
    running = refreshDueCalendars({ db, secret, now, chain: { db, secret, now } })
      .catch(() => rootLogger.error("calendar import refresh failed"))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, 60_000);
      });
  };
  timer = setTimeout(tick, 5_000);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
