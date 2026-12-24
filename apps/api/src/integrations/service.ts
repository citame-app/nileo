import {
  type Appointment,
  type CreateAppointmentRequest,
  type IntegrationAppointment,
  type IntegrationBooking,
  needsFinalPrice,
} from "@sob/contracts";
import {
  appointment,
  auditLog,
  bookingProtection,
  clientProfile,
  type Database,
  staffProfile,
} from "@sob/db";
import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { recordAudit } from "../audit";
import { DomainError } from "../errors";
import { appointmentIntentFingerprint } from "../modules/appointments/intent";
import {
  createAppointment,
  listAppointments,
  updateAppointment,
} from "../modules/appointments/service";
import { findAvailability } from "../modules/availability/service";
import { assertOnlineServices, getBookableServices } from "../modules/services/service";
import { getSalonSettings } from "../modules/settings/service";
import type { IntegrationKey } from "./keys";
import { normalizePhone, phoneDigits } from "./phone";

const YEAR_MS = 366 * 86_400_000;

export interface IntegrationContext {
  db: Database;
  key: IntegrationKey;
  now: Date;
  /** The number the voice platform says is calling. When set, only that number is reachable. */
  caller?: string;
}

/**
 * The number an operation is about. With a caller number from the platform, a different one is
 * refused: whatever the model is talked into, it cannot reach another person's bookings.
 */
function subject(ctx: IntegrationContext, phone: string | undefined): string {
  const caller = ctx.caller ? normalizePhone(ctx.caller) : undefined;
  if (!phone) {
    if (!caller) throw new DomainError("validation_error", "A phone number is required");
    return caller;
  }
  const wanted = normalizePhone(phone);
  if (caller && caller !== wanted)
    throw new DomainError("forbidden", "Only the number that is calling can be used");
  return wanted;
}

const storedDigits = sql<string>`regexp_replace(coalesce(${clientProfile.phone}, ''), '[^0-9]', '', 'g')`;

async function clientsWithPhone(db: Database, phone: string) {
  return db
    .select({ id: clientProfile.id, userId: clientProfile.userId })
    .from(clientProfile)
    .where(
      and(
        isNull(clientProfile.deletedAt),
        isNull(clientProfile.mergedIntoId),
        inArray(storedDigits, phoneDigits(phone)),
      ),
    )
    .orderBy(asc(clientProfile.createdAt), asc(clientProfile.id));
}

async function view(db: Database, rows: Appointment[]): Promise<IntegrationAppointment[]> {
  if (!rows.length) return [];
  const staff = await db
    .select({ id: staffProfile.id, name: staffProfile.displayName })
    .from(staffProfile)
    .where(inArray(staffProfile.id, [...new Set(rows.map((row) => row.staffId))]));
  const names = new Map(staff.map((member) => [member.id, member.name]));
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    ...(row.approvalState ? { approvalState: row.approvalState } : {}),
    ...(row.approvalExpiresAt ? { approvalExpiresAt: row.approvalExpiresAt } : {}),
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    staffName: names.get(row.staffId) ?? "",
    services: row.services.map(({ name, priceCents, currency, sourceUnpriced }) => ({
      name,
      priceCents,
      currency,
      ...(sourceUnpriced ? { sourceUnpriced } : {}),
    })),
  }));
}

async function one(db: Database, id: string): Promise<IntegrationAppointment> {
  const [row] = await db.select().from(appointment).where(eq(appointment.id, id));
  if (!row) throw new DomainError("not_found", "Appointment not found");
  const found = await listAppointments(
    db,
    {
      from: new Date(row.startsAt.getTime() - 1).toISOString(),
      to: new Date(row.endsAt.getTime() + 1).toISOString(),
    },
    { clientId: row.clientId },
  );
  const [result] = await view(
    db,
    found.appointments.filter((item) => item.id === id),
  );
  if (!result) throw new DomainError("not_found", "Appointment not found");
  return result;
}

export async function upcomingAppointments(ctx: IntegrationContext, phone?: string) {
  const clients = await clientsWithPhone(ctx.db, subject(ctx, phone));
  if (!clients.length) return [];
  const found = await listAppointments(
    ctx.db,
    {
      from: ctx.now.toISOString(),
      to: new Date(ctx.now.getTime() + YEAR_MS).toISOString(),
      status: ["booked"],
      pageSize: 20,
    },
    { clientIds: clients.map((client) => client.id) },
  );
  return view(ctx.db, found.appointments);
}

/** Books under the same rules as a customer booking online. */
export async function bookForCaller(ctx: IntegrationContext, input: IntegrationBooking) {
  const { db, key, now } = ctx;
  const phone = subject(ctx, input.phone);

  const intent = {
    id: input.requestId,
    professionalPreference: input.staffId ? "specific" : "any",
    serviceIds: input.serviceIds,
    startsAt: input.startsAt,
    peakPriceReview: input.peakPriceReview,
    priceTermsAccepted: input.priceTermsAccepted,
  } as const;
  const client = { name: input.name, phone };
  const [previous] = await db
    .select({ clientId: appointment.clientId })
    .from(appointment)
    .where(eq(appointment.id, input.requestId));
  if (previous) {
    // A retry of the same request: only the caller it belongs to gets it back.
    const mine = await clientsWithPhone(db, phone);
    if (!mine.some((client) => client.id === previous.clientId))
      throw new DomainError("validation_error", "This requestId was already used");
    const [created] = await db
      .select({ metadata: auditLog.metadata })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entity, "appointment"),
          eq(auditLog.entityId, input.requestId),
          eq(auditLog.action, "appointment.create"),
          eq(auditLog.actorUserId, key.createdBy),
        ),
      )
      .limit(1);
    const original = created?.metadata;
    const staffId = input.staffId ?? original?.staffId;
    if (
      typeof staffId !== "string" ||
      Boolean(original?.priceTermsConfirmed) !== Boolean(input.priceTermsAccepted) ||
      (original?.requestFingerprint !==
        appointmentIntentFingerprint({ ...intent, staffId, client }) &&
        original?.requestFingerprint !==
          appointmentIntentFingerprint({ ...intent, staffId, clientId: previous.clientId }))
    )
      throw new DomainError(
        "booking_intent_conflict",
        "This requestId belongs to a different booking",
      );
    return { appointment: await one(db, input.requestId), replayed: true };
  }

  const services = await getBookableServices(db, input.serviceIds);
  await assertOnlineServices(db, input.serviceIds);
  if (services.some((s) => needsFinalPrice(s.priceType)) && input.priceTermsAccepted !== true)
    throw new DomainError(
      "version_conflict",
      "The price is settled at the salon: confirm the customer accepts, then set priceTermsAccepted",
    );

  const settings = await getSalonSettings(db);
  const date = Temporal.Instant.from(input.startsAt)
    .toZonedDateTimeISO(settings.timezone)
    .toPlainDate()
    .toString();
  const availability = await findAvailability(
    db,
    { date, serviceIds: input.serviceIds, staffId: input.staffId },
    now,
    { onlineOnly: true },
  );
  const slot = availability.slots.find(
    (item) => Date.parse(item.startsAt) === Date.parse(input.startsAt),
  );
  if (!slot)
    throw new DomainError("slot_unavailable", "That time is not free; check availability again");

  // As in online booking, a login's unverified phone never claims a booking; walk-ins match.
  const walkIn = (await clientsWithPhone(db, phone)).find((client) => !client.userId);
  const request: CreateAppointmentRequest = {
    ...intent,
    staffId: slot.staffId,
    ...(walkIn ? { clientId: walkIn.id } : { client }),
  };
  const created = await createAppointment(
    db,
    request,
    { userId: key.createdBy, role: "client" },
    { now },
  );
  await recordAudit(db, {
    actorUserId: key.createdBy,
    action: "integration.appointment_create",
    entity: "appointment",
    entityId: created.id,
    metadata: { keyId: key.id },
  });
  return { appointment: await one(db, created.id), replayed: false };
}

export async function cancelForCaller(ctx: IntegrationContext, id: string, phone?: string) {
  const { db, key, now } = ctx;
  const clients = await clientsWithPhone(db, subject(ctx, phone));
  const [row] = await db
    .select()
    .from(appointment)
    .where(and(eq(appointment.id, id), isNull(appointment.deletedAt)));
  // Same answer for an unknown id and somebody else's.
  if (!row || !clients.some((client) => client.id === row.clientId))
    throw new DomainError("not_found", "Appointment not found");
  if (row.status !== "booked" || row.startsAt <= now)
    throw new DomainError("invalid_state", "Only an upcoming appointment can be cancelled");
  const [late] = await db
    .select({ id: bookingProtection.appointmentId })
    .from(bookingProtection)
    .where(
      and(eq(bookingProtection.appointmentId, id), lte(bookingProtection.cancellationCutoff, now)),
    );
  if (late)
    throw new DomainError(
      "invalid_state",
      "The free cancellation deadline has passed: the salon has to cancel this one",
    );
  await updateAppointment(
    db,
    id,
    { status: "cancelled", version: row.version },
    { userId: key.createdBy, role: "client" },
    { now },
  );
  await recordAudit(db, {
    actorUserId: key.createdBy,
    action: "integration.appointment_cancel",
    entity: "appointment",
    entityId: id,
    metadata: { keyId: key.id },
  });
  return one(db, id);
}
