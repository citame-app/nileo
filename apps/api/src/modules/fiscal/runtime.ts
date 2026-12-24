import { sendPending, receivePending } from "./exchange";
import { journal, summarize } from "./journal";
import { deliver, deliveryConfig, localConfig } from "./delivery";
import type { Database } from "@sob/db";
import { rootLogger } from "../../observability/logger";
import { issuePendingInvoices } from "./service";

/** Invoices settled receipts and refunds shortly after they happen, even if nobody opens them. */
export function startFiscalInvoicing(db: Database) {
  if (
    process.env.NILEO_SPFE === "pre" &&
    (process.env.NILEO_B2B_URL ||
      process.env.NILEO_B2B_INBOX ||
      process.env.NILEO_VERIFACTU === "production")
  )
    throw Error("SPFE PRE requires an isolated test installation");
  const config = deliveryConfig();
  const local = localConfig();
  const lifecycle = async (event: "start" | "stop") => {
    if (local)
      await db.transaction(async (tx) => {
        await journal(tx, event, new Date());
        if (event === "stop") await summarize(tx, new Date(), true);
      });
  };
  const url = process.env.NILEO_B2B_URL,
    token = process.env.NILEO_B2B_TOKEN;
  let sending: Promise<void> | undefined;
  const inbox = process.env.NILEO_B2B_INBOX;
  let receiving: Promise<void> | undefined;
  let stopped = false;
  let running: Promise<unknown> = lifecycle("start").catch(() =>
    rootLogger.error("Fiscal journal start failed"),
  );
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    if (stopped) return;
    if (url && token && !sending)
      sending = sendPending(db, url, token)
        .catch(() => {
          rootLogger.error("B2B exchange failed");
        })
        .finally(() => {
          sending = undefined;
        });
    if (inbox && token && !receiving)
      receiving = receivePending(db, inbox, token)
        .catch(() => {
          rootLogger.error("B2B inbox failed");
        })
        .finally(() => {
          receiving = undefined;
        });
    running = running
      .then(async () => {
        if (local) await db.transaction((tx) => summarize(tx, new Date()));
      })
      .catch(() => rootLogger.error("Fiscal journal summary failed"))
      .then(() => issuePendingInvoices({ db, now: () => new Date() }))
      .catch(() => rootLogger.error("fiscal invoicing pass failed"))
      .then(async () => {
        if (config && !stopped) await deliver(db, config);
      })
      .catch(() => rootLogger.error("AEAT delivery failed; check pending invoices"))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, 30_000);
      });
  };
  timer = setTimeout(tick, 5_000);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await Promise.all([running, sending, receiving]);
      await lifecycle("stop");
    },
  };
}
