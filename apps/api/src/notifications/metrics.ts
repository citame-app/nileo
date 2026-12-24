/** Counters live for one server process or one active salon object. */
export const METRIC_NAMES = [
  "claimed",
  "sent",
  "skipped",
  "retried",
  "dead_lettered",
  "lease_lost",
  "errors",
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

export interface Metrics {
  inc(name: MetricName, by?: number): void;
  snapshot(): Record<MetricName, number>;
  toPrometheus(): string;
}

export function createMetrics(): Metrics {
  const counters = Object.fromEntries(METRIC_NAMES.map((n) => [n, 0])) as Record<
    MetricName,
    number
  >;
  return {
    inc(name, by = 1) {
      counters[name] += by;
    },
    snapshot: () => ({ ...counters }),
    toPrometheus: () =>
      `${METRIC_NAMES.map(
        (n) =>
          `# TYPE sob_notifications_${n}_total counter\nsob_notifications_${n}_total ${counters[n]}`,
      ).join("\n")}\n`,
  };
}

export const PUSH_METRICS = [
  "claimed",
  "sent",
  "skipped",
  "retried",
  "dead_lettered",
  "invalid_tokens",
  "lease_lost",
] as const;
export type PushMetric = (typeof PUSH_METRICS)[number];
export interface DeliveryMetrics {
  reminders: Metrics;
  push: Record<PushMetric, number>;
}

export function createDeliveryMetrics(): DeliveryMetrics {
  return {
    reminders: createMetrics(),
    push: Object.fromEntries(PUSH_METRICS.map((name) => [name, 0])) as Record<PushMetric, number>,
  };
}

export const processDeliveryMetrics = createDeliveryMetrics();
export const processMetrics = processDeliveryMetrics.reminders;
