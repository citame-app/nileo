import { createDeliveryMetrics } from "../../api/src/notifications/metrics";
import { createAppMetrics } from "../../api/src/observability/app-metrics";

// An isolate can host unrelated salons. Process-wide counters have no owner here.
export function salonMetrics(ctx: DurableObjectState) {
  const metrics = createAppMetrics(createDeliveryMetrics());
  const { registry } = metrics;
  const { storage } = ctx;
  const sample = (value: number) => [{ labels: {}, value }];
  registry.gauge("sob_sqlite_database_bytes", "SQLite size in bytes.", [], () =>
    sample(storage.sql.databaseSize),
  );
  registry.gauge("sob_sync_websockets", "Open synchronization WebSockets.", [], () =>
    sample(ctx.getWebSockets().length),
  );
  registry.gauge("sob_alarm_lag_seconds", "Seconds past the scheduled alarm.", [], async () => {
    const at = await storage.getAlarm();
    return sample(at === null ? 0 : Math.max(0, Date.now() - at) / 1000);
  });
  registry.gauge(
    "sob_next_alarm_timestamp_seconds",
    "Unix time of the next scheduled alarm, or zero when none is set.",
    [],
    async () => sample(((await storage.getAlarm()) ?? 0) / 1000),
  );
  registry.gauge(
    "sob_reminders_due",
    "Pending or processing reminders whose scheduled time has arrived.",
    [],
    () => {
      const [row] = storage.sql.exec<{ n: number }>(
        `SELECT count(*) AS n FROM reminder
         WHERE status IN ('pending','processing') AND scheduled_for <= ?`,
        new Date().toISOString().replace("Z", "000Z"),
      );
      return sample(row!.n);
    },
  );
  registry.gauge(
    "sob_job_handlers",
    "Scheduled handlers by last recorded phase.",
    ["phase"],
    () => {
      const counts = storage.sql
        .exec<{ phase: string; n: number }>(
          "SELECT phase, count(*) AS n FROM _nileo_jobs GROUP BY phase",
        )
        .toArray();
      return ["running", "retry", "dead", "done"].map((phase) => ({
        labels: { phase },
        value: counts.find((row) => row.phase === phase)?.n ?? 0,
      }));
    },
  );
  return metrics;
}
