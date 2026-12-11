import { integrationBookingSchema } from "@sob/contracts";
import {
  appointment,
  appointmentService,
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
import { clientRoot } from "../client-identity";
import { DomainError } from "../errors";
import { createAppointment, updateAppointment } from "../modules/appointments/service";
import { findAvailability } from "../modules/availability/service";
import { getBookingPolicy } from "../modules/booking-protection/policy";
import { applicableIntakeForms } from "../modules/clients/intake";
import { saleRow, startPaymentInTransaction } from "../modules/commerce/service";
import { getBookableServices } from "../modules/services/service";
import { getSalonSettings } from "../modules/settings/service";
import { StripeGateway } from "../payments/stripe";
import type { PaymentGateway } from "../payments/types";
import { lockScheduling } from "../tx";
import { normalizePhone } from "./phone";
import type { IntegrationContext } from "./service";

const subject = z.string().regex(/^[a-f0-9]{64}$/);
const visit = z.object({ id: z.uuid(), subject });
export const cloudCommand = z.discriminatedUnion("action", [
  integrationBookingSchema.extend({
    action: z.literal("create"),
    terms: z
      .object({ version: z.number().int().positive(), total: z.number().int().nonnegative() })
      .optional(),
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
  if (input.action === "pay") {
    if (!(gateway instanceof StripeGateway && gateway.supportsEmbedded))
      throw new DomainError("payment_unavailable", "Embedded payments unavailable");
    const hosted = await db.transaction(async (tx) => {
      const row = await current(tx, id, input.subject);
      if (!row?.deposit || row.version !== input.version || row.status !== "booked")
        throw new DomainError("invalid_state", "No deposit due");
      const [data] = await tx
        .select({ receipt: bookingProtection.checkoutId, clientId: appointment.clientId })
        .from(bookingProtection)
        .innerJoin(appointment, eq(appointment.id, bookingProtection.appointmentId))
        .where(eq(appointment.id, id));
      if (!data) throw new DomainError("not_found", "Missing receipt");
      const principal = {
        ...actor,
        clientId: data.clientId,
        staffId: null,
        email: "",
        name: "Cítame Cloud",
      };
      const sale = await saleRow(tx, data.receipt, principal, true);
      const [hold] = await tx
        .select()
        .from(bookingProtection)
        .where(eq(bookingProtection.appointmentId, id));
      if (!hold || hold.state !== "pending" || hold.expiresAt <= now || sale.appointmentId !== id)
        throw new DomainError("invalid_state", "Deposit expired");
      const result = await startPaymentInTransaction(
        tx,
        sale,
        { method: "online_card", amountCents: hold.depositCents, idempotencyKey: id },
        principal,
        { now, gateway },
      );
      if (!result.hosted) throw new DomainError("invalid_state", "Payment not available");
      return result.hosted;
    });
    return gateway.embedded(hosted);
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.subject}, 0))`);
    const previous = await current(tx, id, input.subject);
    if (input.action === "create") {
      if (previous) return { appointment: previous, replayed: true };
      await lockScheduling(tx);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('booking-policy', 0))`);
      const policy = await getBookingPolicy(tx);
      const services = await getBookableServices(tx, input.serviceIds);
      const forms = await applicableIntakeForms(tx, services);
      if (
        input.cash !== !!policy.cloudCashAllowed ||
        (policy.enabled &&
          !input.cash &&
          (!(gateway instanceof StripeGateway && gateway.supportsEmbedded) ||
            input.terms?.version !== policy.version ||
            services.some((s) => s.priceType === "hidden" || s.priceType === "variable"))) ||
        !!input.terms !== (policy.enabled && !input.cash) ||
        services.some((s) => s.currency.toUpperCase() !== "EUR" || s.catalog?.kind === "addon") ||
        forms.some((f) => f.definition.requiredAtBooking)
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
      const settings = await getSalonSettings(tx);
      const date = Temporal.Instant.from(input.startsAt)
        .toZonedDateTimeISO(settings.timezone)
        .toPlainDate()
        .toString();
      const free = await findAvailability(
        tx,
        { date, serviceIds: input.serviceIds, staffId: input.staffId },
        now,
        { onlineOnly: true },
      );
      if (!free.slots.some((slot) => Date.parse(slot.startsAt) === Date.parse(input.startsAt)))
        throw new DomainError("slot_unavailable", "Time unavailable");
      await createAppointment(
        tx,
        {
          id,
          clientId,
          serviceIds: input.serviceIds,
          staffId: input.staffId,
          professionalPreference: "specific",
          startsAt: input.startsAt,
          peakPriceReview: input.peakPriceReview,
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
        { now, onlineIntegration: true },
      );
      await tx
        .insert(cloudVisit)
        .values({ appointmentId: id, subject: input.subject, keyId: key.id });
    } else {
      if (!previous) throw new DomainError("not_found", "Cloud visit not found");
      if (input.action === "read") return { appointment: previous };
      if (previous.status !== "booked" || previous.startsAt <= now)
        throw new DomainError("invalid_state", "Visit is closed");
      if (input.action === "move") {
        if (input.staffId !== previous.staffId)
          throw new DomainError("invalid_state", "Keep the original professional");
        const services = await tx
          .select({ id: appointmentService.serviceId })
          .from(appointmentService)
          .where(eq(appointmentService.appointmentId, id));
        const settings = await getSalonSettings(tx);
        if (!settings.onlineBookingEnabled || !services.length || services.some((s) => !s.id))
          throw new DomainError("invalid_state", "Cannot move visit");
        const date = Temporal.Instant.from(input.startsAt)
          .toZonedDateTimeISO(settings.timezone)
          .toPlainDate()
          .toString();
        const free = await findAvailability(
          tx,
          { date, serviceIds: services.map((s) => s.id as string), staffId: input.staffId },
          now,
          { onlineOnly: true },
        );
        if (!free.slots.some((slot) => Date.parse(slot.startsAt) === Date.parse(input.startsAt)))
          throw new DomainError("slot_unavailable", "Time unavailable");
      }
      await updateAppointment(
        tx,
        id,
        input.action === "move"
          ? { version: input.version, staffId: input.staffId, startsAt: input.startsAt }
          : { version: input.version, status: "cancelled" },
        actor,
        { now },
      );
    }
    return { appointment: await current(tx, id, input.subject) };
  });
}
