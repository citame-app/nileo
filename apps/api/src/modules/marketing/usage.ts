import type { MessageUsage, MessageUsageChannel } from "@sob/contracts";
import {
  accountEmailOutbox,
  type Database,
  marketingCampaign,
  marketingDelivery,
  reminder,
  salonSettings,
} from "@sob/db";
import { and, count, eq, gte, lt } from "drizzle-orm";

const CHANNELS: MessageUsageChannel[] = ["email", "sms", "whatsapp"];

/** First instant of a month (YYYY-MM) and of the next one, in the salon's time zone. */
export function monthBounds(month: string, timeZone: string) {
  const start = Temporal.PlainYearMonth.from(month);
  const at = (ym: Temporal.PlainYearMonth) =>
    new Date(
      ym.toPlainDate({ day: 1 }).toZonedDateTime({ timeZone }).toInstant().epochMilliseconds,
    );
  return { from: at(start), to: at(start.add({ months: 1 })) };
}

/** The current month (YYYY-MM) at `now` in the salon's time zone, and the one before. */
export function currentMonths(now: Date, timeZone: string) {
  const current = Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO(timeZone)
    .toPlainDate()
    .toPlainYearMonth();
  return { current: current.toString(), previous: current.subtract({ months: 1 }).toString() };
}

async function countsBetween(db: Database, from: Date, to: Date) {
  const reminders = await db
    .select({ channel: reminder.channel, kind: reminder.kind, n: count() })
    .from(reminder)
    .where(and(eq(reminder.status, "sent"), gte(reminder.sentAt, from), lt(reminder.sentAt, to)))
    .groupBy(reminder.channel, reminder.kind);
  const deliveries = await db
    .select({
      campaignId: marketingDelivery.campaignId,
      name: marketingCampaign.name,
      trigger: marketingCampaign.trigger,
      purpose: marketingCampaign.purpose,
      channel: marketingDelivery.channel,
      n: count(),
    })
    .from(marketingDelivery)
    .innerJoin(marketingCampaign, eq(marketingCampaign.id, marketingDelivery.campaignId))
    .where(
      and(
        eq(marketingDelivery.status, "sent"),
        gte(marketingDelivery.sentAt, from),
        lt(marketingDelivery.sentAt, to),
      ),
    )
    .groupBy(
      marketingDelivery.campaignId,
      marketingCampaign.name,
      marketingCampaign.trigger,
      marketingCampaign.purpose,
      marketingDelivery.channel,
    );
  const [account] = await db
    .select({ n: count() })
    .from(accountEmailOutbox)
    .where(
      and(
        eq(accountEmailOutbox.status, "sent"),
        gte(accountEmailOutbox.sentAt, from),
        lt(accountEmailOutbox.sentAt, to),
      ),
    );
  return { reminders, deliveries, accountEmails: account?.n ?? 0 };
}

/**
 * Messages sent by channel this month and last month, and this month's split by source:
 * appointment notifications (by kind), account and receipt emails, and each campaign or
 * automation. Only messages the provider accepted (`sent`) count.
 */
export async function messageUsage(db: Database, now: Date, month?: string): Promise<MessageUsage> {
  const [settings] = await db
    .select({ timeZone: salonSettings.timezone })
    .from(salonSettings)
    .limit(1);
  const timeZone = settings?.timeZone ?? "Europe/Madrid";
  const months = month
    ? {
        current: month,
        previous: Temporal.PlainYearMonth.from(month).subtract({ months: 1 }).toString(),
      }
    : currentMonths(now, timeZone);
  const currentRange = monthBounds(months.current, timeZone);
  const previousRange = monthBounds(months.previous, timeZone);
  const [current, previous] = await Promise.all([
    countsBetween(db, currentRange.from, currentRange.to),
    countsBetween(db, previousRange.from, previousRange.to),
  ]);
  const total = (data: typeof current, channel: MessageUsageChannel) =>
    data.reminders.filter((r) => r.channel === channel).reduce((sum, r) => sum + r.n, 0) +
    data.deliveries.filter((d) => d.channel === channel).reduce((sum, d) => sum + d.n, 0) +
    (channel === "email" ? data.accountEmails : 0);
  const sources: MessageUsage["sources"] = [
    ...current.reminders.map((r) => ({
      kind: "appointment" as const,
      id: null,
      name: r.kind,
      channel: r.channel,
      count: r.n,
    })),
    ...(current.accountEmails
      ? [
          {
            kind: "account" as const,
            id: null,
            name: null,
            channel: "email" as const,
            count: current.accountEmails,
          },
        ]
      : []),
    ...current.deliveries.map((d) => ({
      kind:
        d.trigger === "manual" && d.purpose === "campaign"
          ? ("campaign" as const)
          : ("automation" as const),
      id: d.campaignId,
      name: d.name,
      channel: d.channel,
      count: d.n,
    })),
  ].sort((a, b) => b.count - a.count);
  return {
    month: months.current,
    previousMonth: months.previous,
    channels: CHANNELS.map((channel) => ({
      channel,
      current: total(current, channel),
      previous: total(previous, channel),
    })),
    sources,
  };
}
