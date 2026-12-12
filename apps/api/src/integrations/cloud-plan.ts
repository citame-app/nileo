import { integrationQuoteSchema, visitAvailabilitySchema, withStaffPrices } from "@sob/contracts";
import {
  appointment,
  appointmentService,
  appointmentVisitPart,
  type Database,
  staffProfile,
} from "@sob/db";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { DomainError } from "../errors";
import { findVisitAvailability } from "../modules/appointments/visits";
import { totalBlockMinutes } from "../modules/availability/compute";
import { applicableIntakeForms, intakeHash } from "../modules/clients/intake";
import { quotePeakSlot } from "../modules/peak-prices/service";
import { assertOnlineServices, getBookableServices } from "../modules/services/service";
import { getSalonSettings } from "../modules/settings/service";
import type { Tx } from "../tx";

export const staffChoices = z.array(z.uuid()).min(2).max(8);
export const cloudQuoteSchema = integrationQuoteSchema.extend({
  staffId: z.uuid(),
  staffIds: staffChoices.optional(),
});
type Input = z.infer<typeof cloudQuoteSchema>;
export async function planVisit(db: Database | Tx, input: Input) {
  const { staffId, staffIds, serviceIds } = input;
  if (
    new Set(serviceIds).size !== serviceIds.length ||
    (staffIds && (staffIds[0] !== staffId || staffIds.length !== serviceIds.length))
  )
    throw new DomainError("validation_error", "Invalid visit selection");
  await assertOnlineServices(db, serviceIds);
  const services = await getBookableServices(db, serviceIds);
  const forms = (await applicableIntakeForms(db, services)).filter(
    (f) => f.definition.requiredAtBooking,
  );
  if (forms.length > 10) throw new DomainError("invalid_state", "Too many required forms");
  const settings = await getSalonSettings(db);
  if (!settings.onlineBookingEnabled)
    throw new DomainError("invalid_state", "Online booking unavailable");
  const parts = [];
  let start = new Date(input.startsAt);
  const groups = staffIds
    ? serviceIds.map((id, i) => ({ ids: [id], staffId: staffIds[i] ?? staffId }))
    : [{ ids: serviceIds, staffId }];
  for (const group of groups) {
    const lines = withStaffPrices(
      services.filter((s) => group.ids.includes(s.id)),
      group.staffId,
    );
    const price = await quotePeakSlot(db, lines, start, settings.timezone);
    const revisions = forms
      .filter(
        (f) =>
          f.definition.allServices ||
          lines.some(
            (s) =>
              f.definition.serviceIds.includes(s.id) ||
              (s.catalog?.kind === "variant" &&
                f.definition.serviceIds.includes(s.catalog.parentServiceId)),
          ),
      )
      .map((f) => f.id);
    parts.push({
      staffId: group.staffId,
      serviceIds: group.ids,
      startsAt: start.toISOString(),
      price,
      revisions,
    });
    start = new Date(start.getTime() + totalBlockMinutes(lines) * 60000);
  }
  const review =
    staffIds || forms.length
      ? intakeHash({ parts, forms: forms.map((f) => [f.id, f.contentHash]) })
      : (parts[0]?.price.review ?? null);
  return { parts, forms, review, services, settings };
}
export async function cloudQuote(db: Database, input: Input) {
  const plan = await planVisit(db, input);
  return {
    review: plan.review,
    services: plan.parts.flatMap((p) => p.price.services),
    forms: plan.forms.map(({ id, definition }) => ({
      id,
      title: definition.title,
      description: definition.description,
      fields: definition.fields,
    })),
    schedule: plan.parts.map((p) => ({ staffId: p.staffId, startsAt: p.startsAt })),
  };
}

export async function splitSlots(
  db: Database | Tx,
  date: string,
  parts: { staffId: string; serviceIds: string[] }[],
  now: Date,
) {
  const plan = visitAvailabilitySchema.safeParse({
    date,
    parts: parts.map(({ staffId, serviceIds }) => ({ staffId, serviceIds })),
  });
  if (!plan.success) throw new DomainError("validation_error", "Invalid visit");
  const result = await findVisitAvailability(db, plan.data, now, true);
  return {
    slots: result.slots.map(({ startsAt, parts }) => ({ startsAt, staffId: parts[0]?.staffId })),
  };
}

export async function itinerary(db: Pick<Database, "select">, id: string) {
  const rows = await db
    .select({
      id: appointment.id,
      staffId: appointment.staffId,
      staffName: staffProfile.displayName,
      startsAt: appointment.startsAt,
      endsAt: appointment.endsAt,
      status: appointment.status,
      approvalState: appointment.approvalState,
      version: appointment.version,
      deleted: appointment.deletedAt,
      serviceId: appointmentService.serviceId,
    })
    .from(appointmentVisitPart)
    .innerJoin(appointment, eq(appointment.id, appointmentVisitPart.appointmentId))
    .innerJoin(staffProfile, eq(staffProfile.id, appointment.staffId))
    .innerJoin(appointmentService, eq(appointmentService.appointmentId, appointment.id))
    .where(eq(appointmentVisitPart.visitId, id))
    .orderBy(asc(appointmentVisitPart.position));
  return rows[0]?.id === id ? rows : [];
}
