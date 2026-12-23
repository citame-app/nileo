import { permissionsFor } from "@sob/contracts";
import { uuidv7, type Database, desktopDevice, pushDevice, pushJob, pushPreference } from "@sob/db";
import { and, eq, gte, inArray, lt, lte, or, sql } from "drizzle-orm";
import { loadPrincipal } from "../../auth/principal";
import type { NotificationConfig } from "../../config";
import { PermanentProviderError } from "../../notifications/providers/types";
import { backoffMs } from "../../notifications/queue";
import type { NotificationWorker } from "../../notifications/worker";
import {
  createPushSenders,
  InvalidPushTokenError,
  type PushSender,
  type PushTransports,
} from "./providers";
import { loadNotice, renderPush } from "./render";

type Row = typeof pushJob.$inferSelect;
type Outcome =
  | { status: "sent"; messageId: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string }
  | { status: "pending"; error: string; retryAt: Date };

export const PUSH_METRICS = [
  "claimed",
  "sent",
  "skipped",
  "retried",
  "dead_lettered",
  "invalid_tokens",
  "lease_lost",
] as const;
type PushMetric = (typeof PUSH_METRICS)[number];
/** In-process counters of push deliveries (this process only; the queue is the shared truth). */
export const pushMetrics = Object.fromEntries(PUSH_METRICS.map((name) => [name, 0])) as Record<
  PushMetric,
  number
>;

export async function pushQueueStats(db: Database): Promise<Record<string, number>> {
  const stats: Record<string, number> = {
    pending: 0,
    processing: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
  };
  const rows = await db.execute<{ status: string; n: number }>(
    sql`select status, count(*)::int as n from push_job group by status`,
  );
  for (const row of rows) stats[row.status] = row.n;
  const [devices] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from push_device where disabled_at is null`,
  );
  stats.active_devices = devices?.n ?? 0;
  return stats;
}

/**
 * Delivers queued push jobs (leased, fenced, at-least-once, like the reminder queue of ADR
 * 0010). Each send re-reads the device, the recipient's access and choices and the notice, so a
 * device removed, an access revoked, a kind switched off or a deleted appointment since the
 * notice was queued sends nothing. A provider left unconfigured skips its jobs.
 */
export function createPushWorker(options: {
  db: Database;
  config: NotificationConfig;
  senders?: Partial<Record<"fcm" | "apns", PushSender>>;
  transports?: PushTransports;
  now?: () => Date;
  workerId?: string;
  random?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}): NotificationWorker & { close(): Promise<void> } {
  const { db, config } = options;
  const clock = options.now ?? (() => new Date());
  const senders =
    options.senders ?? createPushSenders(config.push, options.transports, options.now);
  const workerId = options.workerId ?? `push-${uuidv7()}`;
  const log =
    options.log ?? ((entry: Record<string, unknown>) => console.log(JSON.stringify(entry)));
  const leaseEnd = () => new Date(clock().getTime() + config.visibilityTimeoutSeconds * 1000);
  const claimable = (now: Date) =>
    or(
      eq(pushJob.status, "pending"),
      and(eq(pushJob.status, "processing"), lt(pushJob.lockedUntil, now)),
    );
  const fence = (row: Row) =>
    and(
      eq(pushJob.id, row.id),
      eq(pushJob.status, "processing"),
      eq(pushJob.lockedBy, workerId),
      eq(pushJob.attempts, row.attempts),
    );

  async function claim(): Promise<Row[]> {
    const now = clock();
    return db.transaction(async (tx) => {
      await tx
        .update(pushJob)
        .set({
          status: "failed",
          lockedUntil: null,
          lastError: "lease expired after the last attempt",
          updatedAt: now,
        })
        .where(
          and(
            eq(pushJob.status, "processing"),
            lt(pushJob.lockedUntil, now),
            gte(pushJob.attempts, config.maxAttempts),
          ),
        );
      const due = await tx
        .select({ id: pushJob.id })
        .from(pushJob)
        .where(and(claimable(now), lte(pushJob.scheduledFor, now)))
        .orderBy(pushJob.scheduledFor, pushJob.id)
        .limit(config.batchSize)
        .for("update", { skipLocked: true });
      if (!due.length) return [];
      return tx
        .update(pushJob)
        .set({
          status: "processing",
          attempts: sql`${pushJob.attempts} + 1`,
          lockedBy: workerId,
          lockedUntil: leaseEnd(),
          updatedAt: now,
        })
        .where(
          inArray(
            pushJob.id,
            due.map((row) => row.id),
          ),
        )
        .returning();
    });
  }

  async function finish(row: Row, outcome: Outcome) {
    const common = { lockedUntil: null, updatedAt: clock() };
    const changes =
      outcome.status === "sent"
        ? {
            ...common,
            status: "sent" as const,
            providerMessageId: outcome.messageId,
            sentAt: clock(),
            lastError: null,
          }
        : outcome.status === "pending"
          ? {
              ...common,
              status: "pending" as const,
              lastError: outcome.error,
              scheduledFor: outcome.retryAt,
            }
          : {
              ...common,
              status: outcome.status,
              lastError: outcome.status === "skipped" ? outcome.reason : outcome.error,
            };
    const updated = await db
      .update(pushJob)
      .set(changes)
      .where(fence(row))
      .returning({ id: pushJob.id });
    if (!updated.length) pushMetrics.lease_lost++;
    return updated.length === 1;
  }

  async function prepare(row: Row) {
    const [device] = await db.select().from(pushDevice).where(eq(pushDevice.id, row.deviceId));
    if (!device) return { skip: "device_removed" } as const;
    if (device.disabledAt) return { skip: "device_disabled" } as const;
    if (device.appDeviceId) {
      const [linked] = await db
        .select({ revokedAt: desktopDevice.revokedAt })
        .from(desktopDevice)
        .where(eq(desktopDevice.id, device.appDeviceId));
      if (!linked || linked.revokedAt) return { skip: "app_device_revoked" } as const;
    }
    const sender = senders[device.provider];
    if (!sender) return { skip: "provider_disabled" } as const;
    const [choice] = await db
      .select({ enabled: pushPreference.enabled })
      .from(pushPreference)
      .where(and(eq(pushPreference.userId, device.userId), eq(pushPreference.kind, row.kind)));
    if (choice && !choice.enabled) return { skip: "kind_disabled" } as const;
    const notice = await loadNotice(db, row.noticeId, row.kind);
    if (!notice) return { skip: "notice_gone" } as const;
    const principal = await loadPrincipal(db, device.userId);
    const visible =
      principal &&
      (principal.role === "owner" ||
        (principal.role === "staff" &&
          (permissionsFor(principal.role, principal.accessPreset).allCalendars ||
            (principal.staffId !== null && principal.staffId === notice.staffId))));
    if (!visible) return { skip: "no_access" } as const;
    return { device, sender, message: renderPush(notice, device.locale) } as const;
  }

  async function deliver(row: Row): Promise<Outcome> {
    const prepared = await prepare(row);
    if ("skip" in prepared) return { status: "skipped", reason: prepared.skip as string };
    const { device, sender, message } = prepared;
    try {
      const result = await sender.send({
        ...message,
        token: device.token,
        platform: device.platform,
      });
      return { status: "sent", messageId: result.messageId };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown";
      if (error instanceof InvalidPushTokenError) {
        await db
          .update(pushDevice)
          .set({ disabledAt: clock(), disabledReason: reason })
          .where(and(eq(pushDevice.id, device.id), eq(pushDevice.token, device.token)));
        pushMetrics.invalid_tokens++;
        return { status: "failed", error: reason };
      }
      if (error instanceof PermanentProviderError || row.attempts >= config.maxAttempts)
        return { status: "failed", error: reason };
      return {
        status: "pending",
        error: reason,
        retryAt: new Date(
          clock().getTime() +
            backoffMs(
              row.attempts,
              config.backoffBaseSeconds,
              config.backoffMaxSeconds,
              options.random ?? Math.random,
            ),
        ),
      };
    }
  }

  let draining = false;
  async function batch(): Promise<number> {
    if (draining) return 0;
    const claimed = await claim();
    pushMetrics.claimed += claimed.length;
    for (const [index, row] of claimed.entries()) {
      if (draining) {
        await db
          .update(pushJob)
          .set({
            status: "pending",
            attempts: sql`${pushJob.attempts} - 1`,
            lockedBy: null,
            lockedUntil: null,
          })
          .where(
            and(
              inArray(
                pushJob.id,
                claimed.slice(index).map(({ id }) => id),
              ),
              eq(pushJob.status, "processing"),
              eq(pushJob.lockedBy, workerId),
            ),
          );
        break;
      }
      // Renew this job's lease right before sending: one that another worker took over is left.
      const owned = await db
        .update(pushJob)
        .set({ lockedUntil: leaseEnd() })
        .where(fence(row))
        .returning({ id: pushJob.id });
      if (!owned.length) {
        pushMetrics.lease_lost++;
        continue;
      }
      let outcome: Outcome;
      try {
        outcome = await deliver(row);
      } catch {
        outcome =
          row.attempts >= config.maxAttempts
            ? { status: "failed", error: "worker_error" }
            : {
                status: "pending",
                error: "worker_error",
                retryAt: new Date(clock().getTime() + config.backoffBaseSeconds * 1000),
              };
      }
      if (await finish(row, outcome)) {
        const metric: PushMetric =
          outcome.status === "sent"
            ? "sent"
            : outcome.status === "skipped"
              ? "skipped"
              : outcome.status === "pending"
                ? "retried"
                : "dead_lettered";
        pushMetrics[metric]++;
        log({
          event: `push.${outcome.status}`,
          jobId: row.id,
          deviceId: row.deviceId,
          noticeId: row.noticeId,
          attempt: row.attempts,
          ...(outcome.status === "skipped" ? { reason: outcome.reason } : {}),
          ...(outcome.status === "failed" || outcome.status === "pending"
            ? { error: outcome.error }
            : {}),
        });
      }
    }
    return claimed.length;
  }

  let active: Promise<number> | undefined;
  const runOnce = () => {
    active ??= batch().finally(() => {
      active = undefined;
    });
    return active;
  };
  let running = false;
  let loop: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  return {
    workerId,
    runOnce,
    start() {
      if (running) return;
      draining = false;
      running = true;
      loop = (async () => {
        while (running) {
          let handled = 0;
          try {
            handled = await runOnce();
          } catch {
            /* Durable rows remain available for the next poll. */
          }
          if (running && handled < config.batchSize)
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, config.pollIntervalMs);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
            });
        }
      })();
    },
    async stop() {
      draining = true;
      running = false;
      wake?.();
      await loop;
      await active;
    },
    async close() {
      await Promise.all(Object.values(senders).map((sender) => sender?.close?.()));
    },
  };
}
