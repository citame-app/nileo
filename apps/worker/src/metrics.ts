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
