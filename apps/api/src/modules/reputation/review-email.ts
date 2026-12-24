import type { ReviewAutoRequest, ReviewAutoRequestState } from "@sob/contracts";
import { type Database, marketingCampaign, marketingDelivery, salonSettings } from "@sob/db";
import { eq, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import { loadPrincipal, type Principal } from "../../auth/principal";
import type { AppConfig, NotificationConfig } from "../../config";
import { DomainError } from "../../errors";
import { rootLogger } from "../../observability/logger";
import type { Tx } from "../../tx";
import { marketingCapabilities } from "../marketing/audience";
import { automaticReviewCandidates, reviewEmailTarget } from "./reviews";

export function reviewEmailEnabled(config: NotificationConfig) {
  const { email, worker } = marketingCapabilities(config);
  return email && worker;
}

export async function queueReviewEmail(
  db: Database,
  p: Principal,
  appointmentId: string,
  now: Date,
  config: NotificationConfig,
) {
  requirePermission(p, "editCatalog");
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`review-email:${appointmentId}`},0))`,
    );
    const current = await loadPrincipal(tx, p.userId);
    if (!current) throw new DomainError("forbidden", "This account is no longer available");
    requirePermission(current, "editCatalog");

    const [existing] = await tx
      .select({ status: marketingDelivery.status })
      .from(marketingDelivery)
      .where(eq(marketingDelivery.reviewAppointmentId, appointmentId));
    if (existing) return existing;
    if (!reviewEmailEnabled(config))
      throw new DomainError("validation_error", "Commercial email is not configured");

    const target = await reviewEmailTarget(tx, appointmentId, now);
    if (!target?.email)
      throw new DomainError(
        "validation_error",
        "This visit is no longer eligible for a review email",
      );
    return insertReviewEmail(tx, target, appointmentId, now, config, current.userId);
  });
}

async function insertReviewEmail(
  tx: Tx,
  target: { clientId: string; locale: string | null },
  appointmentId: string,
  now: Date,
  config: NotificationConfig,
  actorUserId: string | null,
) {
  const spanish = (target.locale ?? config.defaultLocale).toLowerCase().split("-")[0] === "es";
  const [campaign] = await tx
    .insert(marketingCampaign)
    .values({
      name: spanish ? "Solicitud de reseña" : "Review request",
      purpose: "review_request",
      channel: "email",
      subject: spanish
        ? "¿Cómo fue tu visita a {{salon_name}}?"
        : "How was your visit to {{salon_name}}?",
      emailBody: spanish
        ? "Gracias por visitarnos. Si quieres compartir tu experiencia, abre tu cita para dejar una reseña."
        : "Thank you for visiting. If you’d like to share your experience, open your visit to leave a review.",
      status: "scheduled",
      scheduledFor: now,
      activatedAt: now,
      createdBy: actorUserId,
      requestDigest: `review:${appointmentId}`,
    })
    .returning({ id: marketingCampaign.id });
  if (!campaign) throw new Error("Review campaign creation failed");
  const [delivery] = await tx
    .insert(marketingDelivery)
    .values({
      campaignId: campaign.id,
      clientId: target.clientId,
      channel: "email",
      occurrence: "once",
      reviewAppointmentId: appointmentId,
      scheduledFor: now,
    })
    .returning({ status: marketingDelivery.status });
  if (!delivery) throw new Error("Review email queue failed");
  await recordAudit(tx, {
    actorUserId,
    action: actorUserId ? "review.email_requested" : "review.email_auto_requested",
    entity: "appointment",
    entityId: appointmentId,
    metadata: { campaignId: campaign.id },
  });
  return delivery;
}

export async function getAutomaticReviewRequests(
  db: Database,
  p: Principal,
  config: NotificationConfig,
): Promise<ReviewAutoRequestState> {
  requirePermission(p, "editCatalog");
  const [row] = await db
    .select({ delayHours: salonSettings.reviewRequestDelayHours })
    .from(salonSettings);
  return { delayHours: row?.delayHours ?? null, emailEnabled: reviewEmailEnabled(config) };
}

export async function setAutomaticReviewRequests(
  db: Database,
  p: Principal,
  input: ReviewAutoRequest,
  now: Date,
  config: NotificationConfig,
): Promise<ReviewAutoRequestState> {
  requirePermission(p, "editCatalog");
  return db.transaction(async (tx) => {
    const [before] = await tx
      .select({ since: salonSettings.reviewRequestsSince })
      .from(salonSettings)
      .where(eq(salonSettings.id, 1))
      .for("update");
    if (!before) throw new DomainError("not_found", "Salon settings are missing");
    // Only visits that end after the switch is turned on are asked, never the backlog.
    const since = input.delayHours === null ? null : (before.since ?? now);
    const [row] = await tx
      .update(salonSettings)
      .set({
        reviewRequestDelayHours: input.delayHours,
        reviewRequestsSince: since,
        updatedAt: now,
      })
      .where(eq(salonSettings.id, 1))
      .returning({ delayHours: salonSettings.reviewRequestDelayHours });
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "review.automatic_requests.update",
      entity: "salon_settings",
      entityId: "1",
      metadata: { delayHours: input.delayHours },
    });
    return { delayHours: row?.delayHours ?? null, emailEnabled: reviewEmailEnabled(config) };
  });
}

/** Visits queued per sweep. */
const BATCH = 100;
const SWEEP_MS = 5 * 60_000;

export interface ReviewRequestDeps {
  db: Database;
  config: Pick<AppConfig, "notifications">;
  now?: () => Date;
}

/**
 * Queues the review email for each completed visit that ended at least the chosen hours ago
 * and after the automatic requests were switched on. Safe across replicas: each visit is
 * claimed under the same advisory lock as the manual send, which never queues twice.
 */
export async function sendAutomaticReviewRequests(deps: ReviewRequestDeps): Promise<number> {
  const now = deps.now?.() ?? new Date();
  const config = deps.config.notifications;
  if (!reviewEmailEnabled(config)) return 0;
  const [settings] = await deps.db
    .select({
      delayHours: salonSettings.reviewRequestDelayHours,
      since: salonSettings.reviewRequestsSince,
    })
    .from(salonSettings);
  if (!settings?.delayHours || !settings.since) return 0;
  const until = new Date(now.getTime() - settings.delayHours * 3_600_000);
  if (until < settings.since) return 0;
  const ids = await automaticReviewCandidates(deps.db, settings.since, until, BATCH);
  let queued = 0;
  for (const appointmentId of ids) {
    const done = await deps.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`review-email:${appointmentId}`},0))`,
      );
      const [existing] = await tx
        .select({ id: marketingDelivery.id })
        .from(marketingDelivery)
        .where(eq(marketingDelivery.reviewAppointmentId, appointmentId));
      if (existing) return false;
      const target = await reviewEmailTarget(tx, appointmentId, until);
      if (!target?.email) return false;
      await insertReviewEmail(tx, target, appointmentId, now, config, null);
      return true;
    });
    if (done) queued += 1;
  }
  return queued;
}

export function startAutomaticReviewRequests(deps: ReviewRequestDeps) {
  let stopped = false;
  let running: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    if (stopped) return;
    running = sendAutomaticReviewRequests(deps)
      .catch((error) => rootLogger.error("automatic review requests failed", { err: error }))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, SWEEP_MS);
      });
  };
  timer = setTimeout(tick, 7000);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
