import type { Database } from "@sob/db";
import { rootLogger } from "../../observability/logger";
import { settleChainPayments } from "./redeem";
import { refreshCentres } from "./service";
import { deliverDueShipments } from "./stock";

/**
 * Background work of the chain: asks the linked centres every hour what their keys allow, and
 * retries undelivered stock shipments every minute.
 */
export function startChainRefresh(db: Database, secret: string, ownOrigin: string) {
  const deps = { db, secret, ownOrigin, now: () => new Date() };
  let stopped = false;
  const running = new Set<Promise<unknown>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const loop = (work: () => Promise<unknown>, label: string, everyMs: number, firstMs: number) => {
    const tick = () => {
      if (stopped) return;
      const job = work()
        .catch(() => rootLogger.error(label))
        .finally(() => {
          running.delete(job);
          if (!stopped) timers.add(setTimeout(tick, everyMs));
        });
      running.add(job);
    };
    timers.add(setTimeout(tick, firstMs));
  };
  loop(() => refreshCentres(deps), "chain refresh failed", 60 * 60_000, 30_000);
  loop(() => deliverDueShipments(deps), "chain stock delivery failed", 60_000, 20_000);
  loop(() => settleChainPayments(deps), "chain payment reversal failed", 60_000, 25_000);
  return {
    async stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      await Promise.all(running);
    },
  };
}
