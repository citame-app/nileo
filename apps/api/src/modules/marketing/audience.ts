import { createHash } from "node:crypto";
import {
  annualRuleDate,
  CAMPAIGN_SEND_WINDOWS,
  type CampaignDraft,
  type CampaignSendWindow,
  clientFilterSchema,
} from "@sob/contracts";
import { clientProfile, type Database } from "@sob/db";
import { and, sql } from "drizzle-orm";
import { z } from "zod";
import type { NotificationConfig } from "../../config";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { searchFilter } from "../clients/admin";
import { identifiedClient } from "../clients/anonymous";
import { clientFilterConditions } from "../clients/segments";
import { getSalonSettings } from "../settings/service";
import { hasEmailProvider } from "../../notifications/providers";
import { commercialPermissionSql } from "./consent";

type Connection = Database | Tx;
export const MAX_CAMPAIGN_RECIPIENTS = 10000;
export function marketingCapabilities(config: NotificationConfig) {
  return {
    email: hasEmailProvider(config.email),
    sms:
      config.sms.provider === "twilio" &&
      Boolean(config.sms.accountSid && config.sms.authToken && config.sms.from),
    worker: config.workerEnabled || config.externalWorkerEnabled === true,
  };
}
export type AudienceRecipient = {
  clientId: string;
  name: string;
  channel: "email" | "sms";
  occurrence: string;
};
type Candidate = {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  email_allowed: boolean;
  sms_allowed: boolean;
  last_id: string | null;
  first_id: string | null;
  first_at: Date | null;
  last_at: Date | null;
  visits: number;
  birthday: { month?: number; day?: number } | null;
};
const validEmail = z.email();
const normalizedPhone = (value: string | null) => value?.replace(/[\s().-]/g, "") ?? "";

/** The first instant at or after `at` inside the local delivery slot. */
export function alignToSendWindow(
  at: Date,
  window: CampaignSendWindow | null | undefined,
  timeZone: string,
): Date {
  if (!window) return at;
  const { from, to } = CAMPAIGN_SEND_WINDOWS[window];
  const local = Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(timeZone);
  if (local.hour >= from && local.hour < to) return at;
  const day = local.hour < from ? local.toPlainDate() : local.toPlainDate().add({ days: 1 });
  return new Date(
    day
      .toZonedDateTime({ timeZone, plainTime: Temporal.PlainTime.from({ hour: from }) })
      .toInstant().epochMilliseconds,
  );
}
export async function campaignAudience(
  db: Connection,
  campaign: Pick<
    CampaignDraft,
    "audience" | "channel" | "trigger" | "delayMinutes" | "birthdayLeadDays" | "annualRule"
  > & { id: string; version: number; activatedAt?: Date | null },
  capabilities: ReturnType<typeof marketingCapabilities>,
  now: Date,
) {
  const inactiveDays = campaign.audience.inactiveDays;
  const tags = campaign.audience.tags;
  const selectedIds = campaign.audience.selectedClientIds ?? campaign.audience.clientIds;
  const needsSettings =
    campaign.trigger === "birthday" ||
    campaign.trigger === "annual" ||
    campaign.audience.filter !== undefined;
  const settings = needsSettings ? await getSalonSettings(db) : null;
  const filter = campaign.audience.filter
    ? clientFilterSchema.parse(campaign.audience.filter)
    : undefined;
  const filterSql =
    filter && settings
      ? sql`and c.id in (select ${clientProfile.id} from ${clientProfile} where ${and(
          ...clientFilterConditions(filter, { now, timeZone: settings.timezone }, searchFilter),
        )})`
      : sql``;
  const rows = await db.execute<Candidate>(sql`
    with visits as (
      select client_root_id(client_id) as client_id,count(*)::int as visits,min(ends_at) as first_at,max(ends_at) as last_at,
      (array_agg(id order by ends_at,id))[1] as first_id,(array_agg(id order by ends_at desc,id desc))[1] as last_id
      from appointment where status='completed' and deleted_at is null and ends_at<=${now} group by client_root_id(client_id)
    )
    select c.id,c.name,c.email,c.phone,v.visits,v.first_at,v.last_at,v.first_id,v.last_id,c.contact_details->'birthday' as birthday,
      (${commercialPermissionSql(sql`c.id`, "email")}) as email_allowed,
      (${commercialPermissionSql(sql`c.id`, "sms")}) as sms_allowed
    from client_profile c left join visits v on v.client_id=c.id
    where c.deleted_at is null and c.merged_into_id is null
      and ${identifiedClient(sql`c.contact_details`)}
      ${
        selectedIds
          ? sql`and c.id in (${sql.join(
              selectedIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`
          : sql``
      }
      ${
        tags.length
          ? sql`and c.tags && array[${sql.join(
              tags.map((tag) => sql`${tag}`),
              sql`, `,
            )}]::text[]`
          : sql``
      }
      ${filterSql}
      ${inactiveDays !== null ? sql`and v.last_at <= ${new Date(now.getTime() - inactiveDays * 86400000)}` : sql``}
      ${campaign.audience.noFutureAppointments ? sql`and not exists(select 1 from appointment f where f.client_id in(select client_identity_ids(c.id)) and f.status='booked' and f.deleted_at is null and f.ends_at>${now})` : sql``}
    order by c.id limit ${MAX_CAMPAIGN_RECIPIENTS + 1}
  `);
  if (rows.length > MAX_CAMPAIGN_RECIPIENTS)
    throw new DomainError(
      "validation_error",
      "Narrow the campaign audience to at most 10,000 clients",
    );
  const recipients: AudienceRecipient[] = [];
  const destinations = new Set<string>();
  /** Why each candidate was left out, so the review can say how to fix it. */
  const exclusions = {
    notDue: 0,
    noPermission: 0,
    noContact: 0,
    duplicate: 0,
    unavailable: selectedIds ? Math.max(0, selectedIds.length - rows.length) : 0,
  };
  // The injected clock owns the local birthday calculation; no host-timezone dependency.
  const today = settings
    ? Temporal.Instant.fromEpochMilliseconds(now.getTime())
        .toZonedDateTimeISO(settings.timezone)
        .toPlainDate()
    : null;
  const birthdayTarget =
    today && campaign.trigger === "birthday"
      ? today.add({ days: campaign.birthdayLeadDays })
      : null;
  const annualDate =
    today && campaign.trigger === "annual" && campaign.annualRule
      ? annualRuleDate(campaign.annualRule, today.year)
      : null;
  const annualToday = Boolean(
    today && annualDate && annualDate.month === today.month && annualDate.day === today.day,
  );
  for (const row of rows) {
    let occurrence = "once";
    if (campaign.trigger === "first_visit") {
      if (row.visits !== 1 || !row.first_id || !row.first_at) {
        exclusions.notDue++;
        continue;
      }
      const at = new Date(row.first_at).getTime();
      if (at + campaign.delayMinutes * 60000 > now.getTime()) {
        exclusions.notDue++;
        continue;
      }
      if (campaign.activatedAt && at < campaign.activatedAt.getTime()) {
        exclusions.notDue++;
        continue;
      }
      occurrence = `first:${row.first_id}`;
    } else if (campaign.trigger === "inactive") {
      if (
        !row.last_id ||
        !row.last_at ||
        new Date(row.last_at).getTime() + campaign.delayMinutes * 60000 > now.getTime()
      ) {
        exclusions.notDue++;
        continue;
      }
      occurrence = `inactive:${row.last_id}`;
    } else if (campaign.trigger === "birthday") {
      if (
        !birthdayTarget ||
        row.birthday?.month !== birthdayTarget.month ||
        row.birthday?.day !== birthdayTarget.day
      ) {
        exclusions.notDue++;
        continue;
      }
      occurrence = `birthday:${birthdayTarget.year}`;
    } else if (campaign.trigger === "annual") {
      if (!annualToday || !today) {
        exclusions.notDue++;
        continue;
      }
      occurrence = `annual:${today.year}`;
    }
    const email =
      capabilities.email && row.email_allowed && validEmail.safeParse(row.email).success;
    const sms =
      capabilities.sms && row.sms_allowed && /^\+[1-9]\d{7,14}$/.test(normalizedPhone(row.phone));
    const channel =
      campaign.channel === "optimized"
        ? email
          ? "email"
          : sms
            ? "sms"
            : null
        : campaign.channel === "email"
          ? email
            ? "email"
            : null
          : sms
            ? "sms"
            : null;
    if (!channel) {
      const emailContact = capabilities.email && validEmail.safeParse(row.email).success;
      const smsContact = capabilities.sms && /^\+[1-9]\d{7,14}$/.test(normalizedPhone(row.phone));
      const contact =
        campaign.channel === "optimized"
          ? emailContact || smsContact
          : campaign.channel === "email"
            ? emailContact
            : smsContact;
      if (contact) exclusions.noPermission++;
      else exclusions.noContact++;
    }
    if (channel) {
      const address =
        channel === "email" ? row.email!.trim().toLowerCase() : normalizedPhone(row.phone);
      const key = `${channel}:${address}:${occurrence}`;
      if (destinations.has(key)) {
        exclusions.duplicate++;
        continue;
      }
      destinations.add(key);
      recipients.push({ clientId: row.id, name: row.name, channel, occurrence });
    }
  }
  const audienceHash = createHash("sha256")
    .update(
      JSON.stringify({
        id: campaign.id,
        version: campaign.version,
        recipients: recipients.map(({ clientId, channel, occurrence }) => ({
          clientId,
          channel,
          occurrence,
        })),
      }),
    )
    .digest("hex");
  return {
    recipients,
    excluded: (selectedIds?.length ?? rows.length) - recipients.length,
    exclusions,
    audienceHash,
  };
}
