import { type Database, giftCard } from "@sob/db";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { enqueueAccountEmail } from "../../auth/outbox";
import type { AppConfig } from "../../config";
import type { Locale } from "../../notifications/templates";
import { rootLogger } from "../../observability/logger";
import { salonToday } from "../inventory/lots";
import { giftCode, giftCodeHash } from "./code";

const BATCH = 50;
const SWEEP_MS = 60_000;

export interface GiftDeliveryDeps {
  db: Database;
  config: { notifications: AppConfig["notifications"]; auth: Pick<AppConfig["auth"], "secret"> };
  now?: () => Date;
}

type Card = typeof giftCard.$inferSelect;

function lines(locale: Locale, card: Card, code: string): string[] {
  const es = locale === "es-ES";
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "EUR" }).format(
    card.balanceCents / 100,
  );
  const services = card.eligibleServices.map((service) => service.name).join(", ");
  const expires = card.expiresAt?.toLocaleDateString(es ? "es-ES" : "en-GB", {
    timeZone: "Europe/Madrid",
  });
  return [
    `${es ? "Para" : "For"}: ${card.recipientName}`,
    card.senderName ? `${es ? "De" : "From"}: ${card.senderName}` : null,
    card.giftMessage ? `${es ? "Mensaje" : "Message"}: ${card.giftMessage}` : null,
    `${es ? "Importe" : "Value"}: ${money}`,
    services ? `${es ? "Válido para" : "Valid for"}: ${services}` : null,
    `${es ? "Código" : "Code"}: ${code}`,
    expires ? `${es ? "Caduca el" : "Expires on"} ${expires}` : null,
  ].filter((line): line is string => line !== null);
}

/**
 * Emails paid gifts to their recipient on the chosen date. Rows are claimed with SKIP LOCKED and
 * marked in the same transaction as the queued email, so each gift is sent once.
 */
export async function sendDueGifts(deps: GiftDeliveryDeps, ids?: string[]): Promise<number> {
  const now = deps.now?.() ?? new Date();
  const { notifications, auth } = deps.config;
  return deps.db.transaction(async (tx) => {
    const due = await tx
      .select()
      .from(giftCard)
      .where(
        and(
          ids === undefined ? undefined : inArray(giftCard.id, ids),
          isNotNull(giftCard.recipientEmail),
          isNull(giftCard.recipientNotifiedAt),
          eq(giftCard.status, "active"),
          gt(giftCard.balanceCents, 0),
          or(isNull(giftCard.expiresAt), gt(giftCard.expiresAt, now)),
          or(isNull(giftCard.sendOn), lte(giftCard.sendOn, sql`${salonToday(now)}`)),
        ),
      )
      .orderBy(asc(giftCard.createdAt), asc(giftCard.id))
      .limit(BATCH)
      .for("update", { skipLocked: true });
    let queued = 0;
    for (const card of due) {
      if (!card.recipientEmail) continue;
      const code = giftCode(auth.secret, card.id, card.codeNonce);
      // After a secret rotation the code cannot be rebuilt until the salon reissues it.
      if (giftCodeHash(code) !== card.codeHash) continue;
      const status = await enqueueAccountEmail(
        tx,
        notifications.signingSecret,
        {
          kind: "gift_card",
          to: card.recipientEmail,
          url: notifications.publicUrl,
          locale: notifications.defaultLocale,
          expiresInMinutes: 7 * 24 * 60,
          idempotencyKey: `gift-card:${card.id}`,
          details: lines(notifications.defaultLocale, card, code),
        },
        { now, throttleSeconds: 0 },
      );
      await tx.update(giftCard).set({ recipientNotifiedAt: now }).where(eq(giftCard.id, card.id));
      await recordAudit(tx, {
        actorUserId: null,
        action: "gift_card.sent_to_recipient",
        entity: "gift_card",
        entityId: card.id,
        metadata: {},
      });
      if (status === "queued") queued += 1;
    }
    return queued;
  });
}

export function startGiftDelivery(deps: GiftDeliveryDeps) {
  let stopped = false;
  let running: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    if (stopped) return;
    running = sendDueGifts(deps)
      .catch((error) => rootLogger.error("gift delivery failed", { err: error }))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, SWEEP_MS);
      });
  };
  timer = setTimeout(tick, 5000);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
