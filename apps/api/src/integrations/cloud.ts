import { intakeBookingShape, integrationBookingSchema, localDateSchema } from "@sob/contracts";
import {
  appointment,
  appointmentService,
  appointmentVisit,
  appointmentVisitPart,
  bookingProtection,
  clientProfile,
  cloudClient,
  cloudVisit,
  type Database,
  staffProfile,
  user,
} from "@sob/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { loadPrincipal } from "../auth/principal";
import { clientRoot } from "../client-identity";
import { DomainError } from "../errors";
import { createAppointment, updateAppointment } from "../modules/appointments/service";
import { findAvailability } from "../modules/availability/service";
import { getBookingPolicy } from "../modules/booking-protection/policy";
import { intakeHash, submitIntakeResponse } from "../modules/clients/intake";
import { getSalonSettings } from "../modules/settings/service";
import type { PaymentGateway } from "../payments/types";
import { lockScheduling } from "../tx";
import { startCloudDeposit, supportsCloudDeposit } from "./cloud-payments";
import { itinerary, planVisit, splitSlots, staffChoices } from "./cloud-plan";
import { normalizePhone } from "./phone";
import type { IntegrationContext } from "./service";

const subject = z.string().regex(/^[a-f0-9]{64}$/);
const visit = z.object({ id: z.uuid(), subject });
export const cloudCommand = z.discriminatedUnion("action", [
  integrationBookingSchema.extend({
    action: z.literal("create"),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
    expectedCents: z.number().int().nonnegative().optional(),
    terms: z
      .object({ version: z.number().int().positive(), total: z.number().int().nonnegative() })
      .optional(),
    staffIds: staffChoices.optional(),
    intakeResponses: intakeBookingShape.intakeResponses,
    cash: z.boolean().default(false),
    subject,
    phone: z.string().max(32),
    staffId: z.uuid(),
    serviceIds: z
      .array(z.uuid())
      .min(1)
      .max(24)
      .refine((ids) => new Set(ids).size === ids.length),
    linkEmail: z.email().optional(),
  }),
  visit.extend({ action: z.literal("read") }),
  visit.extend({
    action: z.literal("times"),
    date: localDateSchema,
    version: z.number().int().positive(),
  }),
  visit.extend({ action: z.literal("pay"), version: z.number().int().positive() }),
  visit.extend({ action: z.literal("cancel"), version: z.number().int().positive() }),
  visit.extend({
    action: z.literal("move"),
    version: z.number().int().positive(),
    startsAt: integrationBookingSchema.shape.startsAt,
    staffId: z.uuid(),
  }),
]);
type Command = z.infer<typeof cloudCommand>;
async function current(db: Pick<Database, "select">, id: string, ref: string) {
  const [row] = await db
    .select({
      id: appointment.id,
      version: appointment.version,
      status: appointment.status,
      approvalState: appointment.approvalState,
      startsAt: appointment.startsAt,
      endsAt: appointment.endsAt,
      staffId: appointment.staffId,
      staffName: staffProfile.displayName,
      deleted: appointment.deletedAt,
      state: bookingProtection.state,
      amount: bookingProtection.depositCents,
      expires: bookingProtection.expiresAt,
    })
    .from(cloudVisit)
    .innerJoin(appointment, eq(appointment.id, cloudVisit.appointmentId))
    .leftJoin(bookingProtection, eq(bookingProtection.appointmentId, appointment.id))
    .innerJoin(staffProfile, eq(staffProfile.id, appointment.staffId))
    .where(and(eq(cloudVisit.appointmentId, id), eq(cloudVisit.subject, ref)));
  if (!row) return null;
  const { deleted, state, amount, expires, ...rest } = row;
  const steps = await itinerary(db, id);
  if (steps.length) {
    const active = steps.filter((s) => !s.deleted && s.status === "booked");
    return {
      ...rest,
      version: steps.reduce((n, s) => n + s.version, 0),
      staffName: steps.map((s) => s.staffName).join(" → "),
      endsAt: steps.at(-1)?.endsAt ?? row.endsAt,
      status: active.length
        ? "booked"
        : steps.every((s) => s.status === "completed")
          ? "completed"
          : steps.some((s) => s.status === "no_show")
            ? "no_show"
            : "cancelled",
      approvalState: active.some((s) => s.approvalState === "pending")
        ? "pending"
        : active.length
          ? "accepted"
          : row.approvalState,
      segments: steps.map((s) => ({
        id: s.id,
        version: s.version,
        staffId: s.staffId,
        staffName: s.staffName,
        startsAt: s.startsAt,
        status: s.deleted ? "cancelled" : s.status,
      })),
    };
  }
  return {
    ...rest,
    ...(state === "pending" ? { deposit: { amount, expires } } : {}),
    status: deleted || state === "expired" ? "cancelled" : row.status,
  };
}
export async function cloudVisitCommand(
  ctx: IntegrationContext,
  input: Command,
  gateway?: PaymentGateway | null,
) {
  const { db, key, now } = ctx;
  if (!key.cloud) throw new DomainError("forbidden", "Cloud pairing required");
  const actor = { role: "client" as const, userId: key.createdBy };
  const id = input.action === "create" ? input.requestId : input.id;
  if (input.action === "pay") return startCloudDeposit(ctx, input, gateway);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.subject}, 0))`);
    const previous = await current(tx, id, input.subject);
    if (input.action === "create") {
      if (previous) return { appointment: previous, replayed: true };
      await lockScheduling(tx);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('booking-policy', 0))`);
      const policy = await getBookingPolicy(tx);
      if (
        input.expiresAt &&
        (Date.parse(input.expiresAt) <= now.getTime() ||
          policy.cloudContinuity?.hours === 0 ||
          Date.parse(input.startsAt) <=
            now.getTime() + (policy.cloudContinuity?.margin ?? 2) * 3600000)
      )
        throw new DomainError("version_conflict", "Provisional request expired");
      const { parts, forms, review, settings, services } = await planVisit(tx, input);
      if (
        input.expectedCents !== undefined &&
        parts.flatMap((p) => p.price.services).reduce((sum, line) => sum + line.priceCents, 0) !==
          input.expectedCents
      )
        throw new DomainError("version_conflict", "Price changed");
      if (
        (input.peakPriceReview ?? null) !== review ||
        (input.staffIds && policy.enabled && !input.cash)
      )
        throw new DomainError("version_conflict", "Review the services and current prices");
      const packets = input.intakeResponses ?? [];
      if (
        forms.length !== packets.length ||
        forms.some((f) => !packets.some((p) => p.revisionId === f.id))
      )
        throw new DomainError("intake_required", "Complete current booking forms");
      if (
        input.cash !== !!policy.cloudCashAllowed ||
        (policy.enabled &&
          !input.cash &&
          (!supportsCloudDeposit(gateway) ||
            input.terms?.version !== policy.version ||
            services.some((s) => s.priceType === "hidden" || s.priceType === "variable"))) ||
        !!input.terms !== (policy.enabled && !input.cash) ||
        services.some((s) => s.currency.toUpperCase() !== "EUR" || s.catalog?.kind === "addon")
      )
        throw new DomainError("version_conflict", "Check current services and payment terms");
      const [binding] = await tx
        .select()
        .from(cloudClient)
        .where(eq(cloudClient.subject, input.subject));
      let clientId = binding ? (await clientRoot(tx, binding.clientId)).id : undefined;
      if (!clientId && input.linkEmail) {
        const [match] = await tx
          .select({ id: clientProfile.id })
          .from(clientProfile)
          .innerJoin(user, eq(clientProfile.userId, user.id))
          .where(
            and(
              eq(user.email, input.linkEmail.toLowerCase()),
              eq(user.emailVerified, true),
              eq(user.role, "client"),
              isNull(clientProfile.deletedAt),
              isNull(clientProfile.mergedIntoId),
            ),
          );
        clientId = match?.id;
      }
      if (!clientId) {
        const [created] = await tx
          .insert(clientProfile)
          .values({ name: input.name, phone: normalizePhone(input.phone) })
          .returning({ id: clientProfile.id });
        if (!created) throw Error("missing client");
        clientId = created.id;
      }
      const [profile] = await tx.select().from(clientProfile).where(eq(clientProfile.id, clientId));
      if (!profile || profile.deletedAt || profile.bookingAccess === "blocked")
        throw new DomainError("forbidden", "Online booking unavailable");
      if (!binding) await tx.insert(cloudClient).values({ subject: input.subject, clientId });
      const date = Temporal.Instant.from(input.startsAt)
        .toZonedDateTimeISO(settings.timezone)
        .toPlainDate()
        .toString();
      const free = input.staffIds
        ? await splitSlots(tx, date, parts, now)
        : await findAvailability(
            tx,
            { date, serviceIds: input.serviceIds, staffId: input.staffId },
            now,
            { onlineOnly: true, online: true },
          );
      if (!free.slots.some((s) => Date.parse(s.startsAt) === Date.parse(input.startsAt)))
        throw new DomainError("slot_unavailable", "Time unavailable");
      const submitted = new Map<string, string>();
      if (packets.length) {
        const owner = await loadPrincipal(tx, key.createdBy);
        if (owner?.role !== "owner") throw new DomainError("forbidden", "Invalid Cloud owner");
        for (const packet of packets) {
          const submission = await submitIntakeResponse(
            tx,
            clientId,
            { ...packet, idempotencyKey: crypto.randomUUID() },
            owner,
            now,
            input.subject,
          );
          submitted.set(packet.revisionId, submission.id);
        }
      }
      if (input.staffIds)
        await tx.insert(appointmentVisit).values({
          id,
          clientId,
          createdBy: key.createdBy,
          requestHash: intakeHash({ id, subject: input.subject, review }),
        });
      for (const [position, part] of parts.entries()) {
        const created = await createAppointment(
          tx,
          {
            id: position === 0 ? id : crypto.randomUUID(),
            clientId,
            serviceIds: part.serviceIds,
            staffId: part.staffId,
            professionalPreference: "specific",
            startsAt: part.startsAt,
            peakPriceReview: part.price.review ?? undefined,
            intakeSubmissionIds: part.revisions.flatMap(
              (revision) => submitted.get(revision) ?? [],
            ),
            ...(input.terms
              ? {
                  protectionAcceptedVersion: input.terms.version,
                  protectionAcceptedTotalCents: input.terms.total,
                }
              : {}),
            ...(policy.enabled && input.cash
              ? { protectionWaiverReason: "Cítame Cloud · Pago en efectivo en el centro" }
              : {}),
            priceTermsAccepted: input.priceTermsAccepted,
          },
          actor,
          { now, onlineIntegration: true, sequentialContinuation: position > 0 },
        );
        if (input.staffIds)
          await tx
            .insert(appointmentVisitPart)
            .values({ visitId: id, position, appointmentId: created.id });
      }
      await tx
        .insert(cloudVisit)
        .values({ appointmentId: id, subject: input.subject, keyId: key.id });
    } else {
      if (!previous) throw new DomainError("not_found", "Cloud visit not found");
      if (input.action === "read") return { appointment: previous };
      if (previous.version !== input.version)
        throw new DomainError("version_conflict", "Appointment changed");
      if (previous.status !== "booked" || previous.startsAt <= now)
        throw new DomainError("invalid_state", "Visit is closed");
      const steps = await itinerary(tx, id);
      if (steps.length && steps.reduce((sum, step) => sum + step.version, 0) !== input.version)
        throw new DomainError("version_conflict", "Appointment changed");
      const entries = steps.length ? steps : [previous];
      if (input.action !== "cancel") {
        if (input.action === "move" && input.staffId !== previous.staffId)
          throw new DomainError("invalid_state", "Keep the original professional");
        const settings = await getSalonSettings(tx);
        if (
          !settings.onlineBookingEnabled ||
          steps.some((s) => !s.serviceId || s.deleted || s.status !== "booked")
        )
          throw new DomainError("invalid_state", "Cannot move visit");
        const date =
          input.action === "times"
            ? input.date
            : Temporal.Instant.from(input.startsAt)
                .toZonedDateTimeISO(settings.timezone)
                .toPlainDate()
                .toString();
        const services = await tx
          .select({ id: appointmentService.serviceId })
          .from(appointmentService)
          .where(eq(appointmentService.appointmentId, id));
        if (!services.length || services.some((s) => !s.id))
          throw new DomainError("invalid_state", "Choose active services");
        const free = steps.length
          ? await splitSlots(
              tx,
              date,
              steps.map((s) => ({ staffId: s.staffId, serviceIds: [String(s.serviceId)] })),
              now,
            )
          : await findAvailability(
              tx,
              { date, serviceIds: services.map((s) => String(s.id)), staffId: previous.staffId },
              now,
              { onlineOnly: true, online: true },
            );
        if (input.action === "times") return free;
        if (!free.slots.some((s) => Date.parse(s.startsAt) === Date.parse(input.startsAt)))
          throw new DomainError("slot_unavailable", "Time unavailable");
      }
      let next = input.action === "move" ? input.startsAt : "";
      for (const entry of entries) {
        if (entry.status !== "booked" || ("deleted" in entry && entry.deleted)) continue;
        const changed = await updateAppointment(
          tx,
          entry.id,
          input.action === "move"
            ? { version: entry.version, staffId: entry.staffId, startsAt: next }
            : { version: entry.version, status: "cancelled" },
          actor,
          { now },
        );
        next = changed.endsAt;
      }
    }
    return { appointment: await current(tx, id, input.subject) };
  });
}
