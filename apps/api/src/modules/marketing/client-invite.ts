/**
 * "Añadir e invitar": the booking link sent to one client right after the team adds them. The
 * link is a commercial message, so the usual consent rules apply: it goes only on a channel the
 * client agreed to (recorded now when the team says so, with the consent permission), through a
 * one-person booking invitation that the marketing worker delivers like any other.
 */
import {
  bookingInviteChannels,
  type ClientBookingInviteResult,
  type clientBookingInviteSchema,
} from "@sob/contracts";
import type { z } from "zod";
import type { AppDeps } from "../../app";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { clientRoot } from "../../client-identity";
import { marketingCapabilities } from "./audience";
import { consentFor, setMarketingConsent } from "./consent";
import {
  campaignRow,
  cancelCampaign,
  createCampaign,
  previewCampaign,
  queueCampaign,
} from "./service";

const CONSENT_SOURCE = "Agreed when added by the team (Añadir e invitar)";

export async function inviteClientToBook(
  deps: Pick<AppDeps, "db" | "config">,
  clientId: string,
  input: z.output<typeof clientBookingInviteSchema>,
  principal: Principal,
  now: Date,
): Promise<ClientBookingInviteResult> {
  requirePermission(principal, "clients");
  requirePermission(principal, "editCatalog");
  const config = deps.config.notifications;
  const capabilities = marketingCapabilities(config);
  const skipped = (reason: ClientBookingInviteResult["reason"]): ClientBookingInviteResult => ({
    status: "skipped",
    reason,
    campaignId: null,
    channel: null,
  });

  // A retry of a request that already went out answers what it did.
  const previous = await campaignRow(deps.db, input.requestId).catch(() => null);
  if (previous && previous.status !== "draft" && previous.status !== "cancelled")
    return {
      status: "queued",
      reason: null,
      campaignId: previous.id,
      channel: previous.channel === "sms" ? "sms" : "email",
    };

  const client = await clientRoot(deps.db, clientId);
  if (!capabilities.worker) return skipped("not_configured");

  let consent = await consentFor(deps.db, client.id);
  for (const channel of input.consent) {
    if (consent[channel].enabled) continue;
    consent = await setMarketingConsent(
      deps.db,
      client.id,
      { channel, enabled: true, version: consent[channel].version, source: CONSENT_SOURCE },
      principal,
    );
  }

  const plan = bookingInviteChannels({
    channel: input.channel,
    email: client.email,
    phone: client.phone,
    consent: { email: consent.email.enabled, sms: consent.sms.enabled },
    configured: { email: capabilities.email, sms: capabilities.sms },
  });
  if (!plan.channels.length) return skipped(plan.reason);

  const channel = plan.channels.length > 1 ? "optimized" : plan.channels[0]!;
  const campaign = await createCampaign(
    deps.db,
    {
      id: input.requestId,
      name: input.name,
      channel,
      subject: input.subject,
      emailBody: input.body,
      smsBody: input.body,
      audience: {
        tags: [],
        inactiveDays: null,
        noFutureAppointments: false,
        selectedClientIds: [client.id],
      },
      trigger: "manual",
      delayMinutes: 0,
      birthdayLeadDays: 0,
      annualRule: null,
      sendWindow: null,
    },
    principal,
  );
  const preview = await previewCampaign(deps.db, campaign.id, principal, config, now);
  const recipient = preview.sample[0];
  if (!preview.eligible || !recipient) {
    // The audience rules said no after all (an opt-out on a linked profile, an invalid address).
    await cancelCampaign(deps.db, campaign.id, preview.version, principal).catch(() => undefined);
    return skipped("no_consent");
  }
  await queueCampaign(
    deps.db,
    campaign.id,
    { version: preview.version, audienceHash: preview.audienceHash, scheduledFor: null },
    principal,
    config,
    now,
  );
  return { status: "queued", reason: null, campaignId: campaign.id, channel: recipient.channel };
}
