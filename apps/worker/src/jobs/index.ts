import { fiscalEnvironment } from "../../../api/src/modules/fiscal/context";
import type { Database } from "@sob/db";
import { createAccountEmailWorker } from "../../../api/src/auth/outbox";
import type { AppConfig } from "../../../api/src/config";
import { runMaintenance } from "../../../api/src/maintenance";
import { expirePendingApprovals } from "../../../api/src/modules/appointments/approval";
import { expireBookingHolds } from "../../../api/src/modules/booking-protection/value";
import { refreshDueCalendars } from "../../../api/src/modules/calendar-import/service";
import { settleChainPayments } from "../../../api/src/modules/chain/redeem";
import type { ChainDeps } from "../../../api/src/modules/chain/remote";
import { refreshCentres } from "../../../api/src/modules/chain/service";
import { deliverDueShipments } from "../../../api/src/modules/chain/stock";
import {
  cleanPaymentHooks,
  deliverPaymentHooks,
  PAYMENT_HOOK_RETENTION_DAYS,
} from "../../../api/src/modules/commerce/payment-hooks";
import { deliver } from "../../../api/src/modules/fiscal/delivery";
import { receivePending, sendPending } from "../../../api/src/modules/fiscal/exchange";
import { summarize } from "../../../api/src/modules/fiscal/journal";
import {
  issuePendingInvoices,
  simplifiedLimitCents,
} from "../../../api/src/modules/fiscal/service";
import { sendDueGifts } from "../../../api/src/modules/gift-cards/delivery";
import { EXPIRY_WARNING_DAYS } from "../../../api/src/modules/inventory/lots";
import {
  sendExpiryAlerts,
  sendLowStockAlerts,
} from "../../../api/src/modules/inventory/low-stock-alerts";
import { expireInventoryHolds } from "../../../api/src/modules/inventory/reservations";
import { marketingCapabilities } from "../../../api/src/modules/marketing/audience";
import { createMarketingWorker } from "../../../api/src/modules/marketing/worker";
import { runMembershipBilling } from "../../../api/src/modules/passes/billing";
import { createPushWorker } from "../../../api/src/modules/push/worker";
import {
  reviewEmailEnabled,
  sendAutomaticReviewRequests,
} from "../../../api/src/modules/reputation/review-email";
import { expireRewardReservations } from "../../../api/src/modules/rewards/expiry";
import { expireLoyaltyLots } from "../../../api/src/modules/rewards/value";
import { runWaitlist } from "../../../api/src/modules/waitlist/matching";
import type { Providers } from "../../../api/src/notifications/providers";
import {
  createDeliveryMetrics,
  type DeliveryMetrics,
} from "../../../api/src/notifications/metrics";
import { createNotificationWorker } from "../../../api/src/notifications/worker";
import { type Lookup, readCapped } from "../../../api/src/outbound";
import { recurringSettings } from "../../../api/src/payments/recurring-settings";
import { RedsysGateway } from "../../../api/src/payments/redsys";
import { accountProvider } from "./account-mail";
import { b2bOutbox } from "./b2b";
import { cloudEvents } from "./cloud-events";
import { salonDeadlines } from "./deadlines";
import { finishOfferCheck, syncCampaignChannels } from "./eligibility";
import { giftQueue } from "./gifts";
import { createScheduler, type Deadline, type Job, type JobStorage } from "./scheduler";

export type { JobStorage } from "./scheduler";

export interface SalonJobOptions {
  storage: JobStorage;
  db: Database;
  config: AppConfig;
  providers: Providers;
  delivery?: DeliveryMetrics;
  now?: () => Date;
  fetch?: typeof fetch;
  lookup?: Lookup;
  chainLocal?: ChainDeps["local"];
  fiscal?: {
    exchange?: { url?: string; inbox?: string; token: string };
    aeat?: {
      config: Parameters<typeof deliver>[1];
      post: NonNullable<Parameters<typeof deliver>[2]>;
    };
    localSigning?: boolean;
  };
}

function periodic(interval: number, run: Job["run"]): Job {
  return {
    next: (last) => ({ key: String(last), at: last === null ? 0 : last + interval }),
    repeatAfterMs: interval,
    run,
  };
}

// A provider can fail without throwing. Require the source queue to record progress.
function queue(next: () => Deadline | null, run: Job["run"]): Job {
  return {
    next,
    // Domain rows still awaiting work must recover after a prolonged provider outage.
    repeatAfterMs: 3_600_000,
    async run(due) {
      await run(due);
      if (next()?.key === due.key) throw new Error("Unacknowledged job");
    },
  };
}

/**
 * Construct once per salon after installing its schema. Await schedule() after imports and at
 * initialization. Pair beforeWrite() with schedule() in finally. Forward the DO alarm to alarm().
 */
export function createSalonJobs(options: SalonJobOptions) {
  const { storage, db, config, providers, lookup, fiscal } = options;
  const now = options.now ?? (() => new Date());
  const clock = () => now().getTime();
  const request = options.fetch ?? fetch;
  const gifts = giftQueue(storage.sql, clock, config.auth.secret);
  const next = salonDeadlines(storage.sql, {
    warningDays: EXPIRY_WARNING_DAYS,
    invoiceLimit: simplifiedLimitCents(),
    hookRetentionDays: PAYMENT_HOOK_RETENTION_DAYS,
  });
  const deps = { db, config, now };
  const chain = {
    db,
    now,
    secret: config.auth.secret,
    ownOrigin: config.auth.baseURL,
    local: options.chainLocal,
    fetch: request,
    lookup,
  };
  const jobs: Record<string, Job> = {
    approvals: queue(next.approvals, () => expirePendingApprovals(db, now())),
    bookings: queue(next.bookings, () => expireBookingHolds(db, now())),
    inventory: queue(next.inventory, () => expireInventoryHolds(db, now())),
    rewards: queue(next.rewards, () => expireRewardReservations(db, now())),
    loyalty: queue(next.loyalty, () => expireLoyaltyLots(db, now())),
    waitlist: queue(next.waitlist, async ({ key }) => {
      const result = await runWaitlist(db, { now: now() });
      finishOfferCheck(storage.sql, key, result.offersExpired + result.offersWithdrawn);
    }),
    lowStock: queue(next.lowStock, () => sendLowStockAlerts(deps)),
    stockExpiry: queue(next.stockExpiry, () => sendExpiryAlerts(deps)),
    gifts: queue(gifts.next, async () => {
      const ids = gifts.dueIds();
      if (ids.length) await sendDueGifts(deps, ids);
    }),
    invoices: queue(next.invoices, () => issuePendingInvoices(deps)),
    hooks: queue(next.hooks, () =>
      deliverPaymentHooks({ ...deps, hookFetch: request, hookLookup: lookup }),
    ),
    hookCleanup: queue(next.hookCleanup, () => cleanPaymentHooks(db, now())),
    calendars: queue(next.calendars, () => refreshDueCalendars({ ...chain, chain })),
    centres: { next: next.centres, run: () => refreshCentres(chain), repeatAfterMs: 3_600_000 },
    shipments: queue(next.shipments, () => deliverDueShipments(chain)),
    reversals: queue(next.reversals, () => settleChainPayments(chain)),
    cloud: cloudEvents(storage.sql, db, request, clock),
  };
  if (config.notifications.workerEnabled) {
    const delivery = options.delivery ?? createDeliveryMetrics();
    const notifications = {
      ...config.notifications,
      batchSize: Math.min(config.notifications.batchSize, 5),
    };
    const worker = () => ({ db, config: notifications, now, workerId: crypto.randomUUID() });
    jobs.reminders = queue(next.reminders, () =>
      createNotificationWorker({
        ...worker(),
        metrics: delivery.reminders,
        providers,
        emailFetch: request,
        whatsappFetch: request,
      }).runOnce(),
    );
    const email = providers.email;
    if (email) {
      jobs.accountMail = queue(next.accountMail, () => {
        const batch = worker();
        return createAccountEmailWorker({
          ...batch,
          provider: accountProvider(storage.sql, email, batch.workerId),
          secret: notifications.signingSecret,
        }).runOnce();
      });
    }
    syncCampaignChannels(storage.sql, marketingCapabilities(notifications));
    jobs.marketing = queue(next.marketing, ({ key }) => {
      const [priorityCampaignId] = JSON.parse(key) as [string];
      return createMarketingWorker({ ...worker(), providers, priorityCampaignId }).runOnce();
    });
    jobs.push = queue(next.push, () =>
      createPushWorker({
        ...worker(),
        metrics: delivery.push,
        transports: {
          fetch: request,
          async apns({ origin, path, headers, body }) {
            const response = await request(origin + path, {
              method: "POST",
              headers,
              body,
              redirect: "error",
              signal: AbortSignal.timeout(30_000),
            });
            return {
              status: response.status,
              headers: { "apns-id": response.headers.get("apns-id") ?? "" },
              body: (await readCapped(response, 16_384)) ?? "",
            };
          },
        },
      }).runOnce(),
    );
    if (email && reviewEmailEnabled(notifications))
      jobs.reviews = queue(next.reviews, () => sendAutomaticReviewRequests(deps));
  }
  if (config.maintenance.enabled) {
    jobs.maintenance = periodic(config.maintenance.intervalHours * 3_600_000, () =>
      runMaintenance(db, { now: now(), retention: config.maintenance.retention }),
    );
  }
  const gateway = config.payments.redsys ? new RedsysGateway(config.payments.redsys) : null;
  if (recurringSettings(config, gateway))
    jobs.billing = queue(next.billing, () => runMembershipBilling({ ...deps, gateway }));

  const { exchange, aeat, localSigning } = fiscal ?? {};
  if (aeat && localSigning) throw new Error("Choose local signing or transmission");
  if (aeat && typeof aeat.post !== "function") throw new Error("Missing AEAT mTLS transport");
  if (exchange || aeat?.config.mode === "production") {
    if (fiscalEnvironment().NILEO_SPFE === "pre")
      throw new Error("SPFE PRE requires an isolated test installation");
  }
  if (exchange?.url) {
    const url = exchange.url;
    jobs.b2b = b2bOutbox(storage.sql, clock, (id) =>
      sendPending(db, url, exchange.token, request, id),
    );
  }
  if (exchange?.inbox) {
    const inbox = exchange.inbox;
    jobs.inbox = periodic(300_000, () => receivePending(db, inbox, exchange.token, request));
  }
  if (aeat) {
    jobs.aeat = queue(
      () => next.aeat(aeat.config.mode),
      () => deliver(db, aeat.config, aeat.post),
    );
  }
  if (localSigning)
    jobs.journal = periodic(355 * 60_000, () => db.transaction((tx) => summarize(tx, now())));
  return createScheduler(storage, jobs, clock);
}
