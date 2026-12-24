import { migrateCertificate } from "./modules/fiscal/vault";
import { assertNotBooksyReviewDatabase, createDb } from "@sob/db";
import { RedisClient } from "bun";
import { createApp } from "./app";
import { OAuthSigningKeyError } from "./auth/signing-readiness";
import { loadConfig } from "./config";
import { startCloudEvents } from "./integrations/cloud-events";
import { startMaintenance } from "./maintenance";
import { startApprovalExpiry } from "./modules/appointments/approval";
import { startBookingExpiry } from "./modules/booking-protection/runtime";
import { startCalendarImport } from "./modules/calendar-import/runtime";
import { startChainRefresh } from "./modules/chain/runtime";
import { startPaymentHooks } from "./modules/commerce/payment-hooks";
import { startFiscalInvoicing } from "./modules/fiscal/runtime";
import { startGiftDelivery } from "./modules/gift-cards/delivery";
import { startLowStockAlerts } from "./modules/inventory/low-stock-alerts";
import { startInventoryExpiry } from "./modules/inventory/runtime";
import { startMembershipBilling } from "./modules/passes/runtime";
import { startAutomaticReviewRequests } from "./modules/reputation/review-email";
import { startRewardsExpiry } from "./modules/rewards/runtime";
import { startWaitlist } from "./modules/waitlist/runtime";
import { createProviders } from "./notifications/providers";
import { startNotificationRuntime } from "./notifications/runtime";
import { ensureOAuthSeeds } from "./oauth/clients";
import { rootLogger } from "./observability/logger";
import { serveApi } from "./server";
import { checkServiceDatabase } from "./startup-database";

// Fails fast (with every problem listed) when the environment is incomplete.
const config = loadConfig();
assertNotBooksyReviewDatabase(config.databaseUrl);
const { db, close: closeDb } = createDb(config.databaseUrl);
await checkServiceDatabase(db);
await migrateCertificate();
const valkey = new RedisClient(config.valkeyUrl);
await valkey.send("PING", []);
await ensureOAuthSeeds(db, config);

// Account emails (verification, reset, invitation) use the same provider settings as reminders.
const emailProvider = createProviders(config.notifications).email;
const app = createApp({ db, valkey, config, emailProvider });
try {
  await app.ready();
} catch (error) {
  rootLogger.error("api startup checks failed", {
    reason: error instanceof OAuthSigningKeyError ? error.message : "Unable to initialize the API",
  });
  process.exit(1);
}
const inventoryExpiry = startInventoryExpiry(db);
const approvalExpiry = startApprovalExpiry(db);
const lowStockAlerts = startLowStockAlerts({ db, config });
const reviewRequests = startAutomaticReviewRequests({ db, config });
const giftDelivery = startGiftDelivery({ db, config });
const bookingExpiry = startBookingExpiry(db);
const rewardsExpiry = startRewardsExpiry(db);
const waitlist = startWaitlist(db);
const calendarImport = startCalendarImport(db, config.auth.secret);
const cloudEvents = startCloudEvents(db);
const paymentHooks = startPaymentHooks({ db, config });
const chainRefresh = startChainRefresh(db, config.auth.secret, config.auth.baseURL);
const fiscalInvoicing = startFiscalInvoicing(db);

// Optional in-process notification worker (NOTIFY_WORKER_ENABLED). `bun run worker` runs the same code alone.
const notifications = startNotificationRuntime({ db, config });

// Housekeeping runs where the queue worker runs: in this process only in all-in-one mode.
const maintenance =
  config.notifications.workerEnabled && config.maintenance.enabled
    ? startMaintenance({
        db,
        intervalHours: config.maintenance.intervalHours,
        retention: config.maintenance.retention,
      })
    : null;

const server = serveApi(app, {
  port: config.port,
  idleTimeoutSeconds: config.http.idleTimeoutSeconds,
  maxRequestBodyBytes: config.http.maxRequestBodyBytes,
});
rootLogger.info("api listening", { port: server.port });
const membershipBilling = startMembershipBilling({ db, config });

/**
 * Graceful shutdown, in the order that loses nothing: tell the load balancer first (`/ready`
 * turns 503), wait out the grace period, stop accepting connections and let in-flight requests
 * finish, end SSE streams, stop the worker after its current job, then close Postgres and Valkey.
 */
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  rootLogger.info("shutdown requested", { signal, graceMs: config.shutdownGraceMs });
  app.drain();
  if (config.shutdownGraceMs > 0) await Bun.sleep(config.shutdownGraceMs);
  try {
    await app.shutdown(); // SSE streams must end or `server.stop()` waits for them forever
    await server.stop();
    await emailProvider?.close?.();
    await Promise.all([
      notifications?.stop(),
      maintenance?.stop(),
      inventoryExpiry.stop(),
      approvalExpiry.stop(),
      lowStockAlerts.stop(),
      reviewRequests.stop(),
      giftDelivery.stop(),
      bookingExpiry.stop(),
      rewardsExpiry.stop(),
      waitlist.stop(),
      calendarImport.stop(),
      chainRefresh.stop(),
      paymentHooks.stop(),
      cloudEvents.stop(),
      fiscalInvoicing.stop(),
      membershipBilling?.stop(),
    ]);
    await closeDb();
    valkey.close();
    rootLogger.info("shutdown complete");
    process.exit(0);
  } catch (error) {
    rootLogger.error("shutdown failed", { err: error });
    process.exit(1);
  }
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => void shutdown(signal));
}
