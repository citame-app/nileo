import { createHmac } from "node:crypto";
import {
  type AvailabilityResponse,
  type BookingCatalog,
  type BookingMethod,
  type BookingQuote,
  type BookingResult,
  type BookingSelection,
  type BookingSlotQuery,
  type BookingSubmission,
  type Service,
  createCheckoutSchema,
  hostedPaymentFormSchema,
  withStaffPrices,
} from "@sob/contracts";
import { appointment, auditLog, bookingProtection, checkoutPayment, type Database } from "@sob/db";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDeps } from "../../app";
import { recordAudit } from "../../audit";
import { authorizeAppointmentCreate } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { PaymentGateway } from "../../payments/types";
import { lockScheduling, type Tx } from "../../tx";
import { findAppointmentReplay } from "../appointments/replay";
import { createAppointment } from "../appointments/service";
import { findAvailability } from "../availability/service";
import { getBookingPolicy } from "../booking-protection/policy";
import { applicableIntakeForms } from "../clients/intake";
import { gatewayFor } from "../commerce/hosted-tenders";
import {
  createCheckoutInTransaction,
  resumeHostedPayment,
  saleRow,
  startPaymentInTransaction,
} from "../commerce/service";
import { quotePeakSlot } from "../peak-prices/service";
import { listServices, onlineServicesByIds } from "../services/service";
import { assertOnlineBookingEnabled, getSalonSettings } from "../settings/service";
import { listStaff } from "../staff/service";

const action = "booking_elements.created";
const conflict = () =>
  new DomainError("booking_intent_conflict", "Choose a new request ID for a different booking");
const changed = () => new DomainError("version_conflict", "Review the updated booking terms");
const unavailable = () =>
  new DomainError("payment_unavailable", "The requested payment method is not available");

async function salon(db: Database | Tx) {
  const settings = await getSalonSettings(db);
  assertOnlineBookingEnabled(settings, "client");
  return settings;
}

/** Never offer a price the salon hides or needs to determine later, or omit required forms. */
async function supported(db: Database | Tx, services: Service[]) {
  const forms = await applicableIntakeForms(db, services);
  const required = new Set<string>();
  for (const { definition } of forms) {
    if (!definition.requiredAtBooking) continue;
    if (definition.allServices) return [];
    for (const id of definition.serviceIds) required.add(id);
  }
  return services.filter(
    (s) =>
      s.catalog?.kind !== "addon" &&
      (!s.priceType || s.priceType === "fixed" || s.priceType === "free") &&
      !required.has(s.id) &&
      !(s.catalog?.kind === "variant" && required.has(s.catalog.parentServiceId)),
  );
}

export async function bookingCatalog({ db }: AppDeps): Promise<BookingCatalog> {
  const { name, timezone } = await salon(db);
  const [items, members] = await Promise.all([listServices(db), listStaff(db)]);
  const assigned = new Set(members.flatMap((m) => m.serviceIds));
  const services = (await supported(db, items))
    .filter((s) => assigned.has(s.id))
    .map(({ id, name, description, durationMinutes, priceCents, currency }) => ({
      id,
      name,
      description,
      durationMinutes,
      priceCents,
      currency,
    }));
  const ids = new Set(services.map((s) => s.id));
  const staff = members
    .map(({ id, displayName, serviceIds }) => ({
      id,
      displayName,
      serviceIds: serviceIds.filter((id) => ids.has(id)),
    }))
    .filter((m) => m.serviceIds.length);
  return { name, timezone, services, staff };
}

async function serviceFor(db: Database | Tx, id: string) {
  const [item] = await supported(db, await onlineServicesByIds(db, [id]));
  if (!item) throw new DomainError("not_found", "Service unavailable");
  return item;
}

function availability(
  db: Database | Tx,
  now: Date,
  service: Service,
  date: string,
  staffId?: string,
) {
  return findAvailability(db, { serviceIds: [service.id], staffId, date }, now, {
    services: [service],
    onlineOnly: true,
    online: true,
  });
}

export async function bookingSlots(
  deps: AppDeps,
  input: BookingSlotQuery,
): Promise<AvailabilityResponse> {
  await salon(deps.db);
  const item = await serviceFor(deps.db, input.serviceId);
  return availability(deps.db, deps.now?.() ?? new Date(), item, input.date, input.staffId);
}

async function quote(
  deps: AppDeps,
  db: Database | Tx,
  input: BookingSelection,
  gateway: PaymentGateway | null,
  now: Date,
) {
  const { serviceId, staffId, startsAt } = input;
  const { timezone, onlineApprovalRequired: approvalRequired } = await salon(db);
  const item = await serviceFor(db, serviceId);
  const date = Temporal.Instant.from(startsAt)
    .toZonedDateTimeISO(timezone)
    .toPlainDate()
    .toString();
  const { slots } = await availability(db, now, item, date, staffId);
  if (
    !slots.some(
      (slot) => Date.parse(slot.startsAt) === Date.parse(startsAt) && slot.staffId === staffId,
    )
  )
    throw new DomainError("slot_unavailable", "Select another available time");
  const peak = await quotePeakSlot(
    db,
    withStaffPrices([item], staffId),
    new Date(startsAt),
    timezone,
  );
  const line = peak.services[0];
  if (!line) throw changed();
  const { priceCents: totalCents, currency } = line;
  const terms = await getBookingPolicy(db);
  const {
    version,
    holdMinutes,
    cancellationWindowMinutes,
    lateCancellationBasisPoints,
    noShowBasisPoints,
  } = terms;
  const policy =
    terms.enabled && totalCents > 0
      ? {
          version,
          holdMinutes,
          cancellationWindowMinutes,
          lateCancellationBasisPoints,
          noShowBasisPoints,
        }
      : null;
  const online = currency === "EUR" && totalCents > 0 && !approvalRequired ? gateway : null;
  const methods: BookingMethod[] = policy ? [] : ["cash"];
  if (online) {
    methods.push("card");
    if (online.supportsBizum) methods.push("bizum");
  }
  if (!methods.length) throw unavailable();
  const deposit =
    terms.depositKind === "fixed"
      ? terms.depositValue
      : Math.max(1, Math.ceil((totalCents * terms.depositValue) / 10000));
  const dueNowCents = policy ? Math.min(deposit, totalCents) : online ? totalCents : 0;
  const details = {
    totalCents,
    currency,
    dueNowCents,
    methods,
    provider: online?.provider ?? null,
    approvalRequired,
    policy,
  };
  const review = createHmac("sha256", deps.config.auth.secret)
    .update(
      JSON.stringify([
        "booking-elements-v1",
        deps.config.syncReplicaGeneration,
        serviceId,
        staffId,
        startsAt,
        item.quoteHash,
        peak.review,
        online?.environment,
        details,
      ]),
    )
    .digest("hex");
  return { offer: { ...details, review }, peakReview: peak.review, serviceQuote: item.quoteHash };
}
export async function bookingQuote(deps: AppDeps, input: BookingSelection): Promise<BookingQuote> {
  return (await quote(deps, deps.db, input, await gatewayFor(deps), deps.now?.() ?? new Date()))
    .offer;
}

function clientId(principal: Principal) {
  if (principal.role !== "client" || !principal.clientId)
    throw new DomainError("forbidden", "A verified client is required");
  return principal.clientId;
}

/** Only an appointment created here by this user, and only its original payment. */
async function readBooking(db: Database | Tx, principal: Principal, id: string) {
  const [row] = await db
    .select({
      id: appointment.id,
      startsAt: appointment.startsAt,
      status: appointment.status,
      approval: appointment.approvalState,
      metadata: auditLog.metadata,
      protection: bookingProtection.state,
      expiresAt: bookingProtection.expiresAt,
    })
    .from(appointment)
    .innerJoin(
      auditLog,
      and(
        eq(auditLog.action, action),
        eq(auditLog.entity, "appointment"),
        eq(auditLog.entityId, id),
        eq(auditLog.actorUserId, principal.userId),
      ),
    )
    .leftJoin(bookingProtection, eq(bookingProtection.appointmentId, appointment.id))
    .where(
      and(
        eq(appointment.id, id),
        eq(appointment.clientId, clientId(principal)),
        isNull(appointment.deletedAt),
      ),
    );
  if (!row) return null;
  const { paymentId } = row.metadata;
  if (typeof paymentId !== "string")
    return { ...row, payment: null, receipt: null, provider: null, paymentId: null };
  const [payment] = await db
    .select({
      paymentId: checkoutPayment.id,
      receipt: checkoutPayment.checkoutId,
      payment: checkoutPayment.status,
      provider: checkoutPayment.provider,
    })
    .from(checkoutPayment)
    .where(eq(checkoutPayment.id, paymentId));
  if (!payment) throw unavailable();
  return { ...row, ...payment };
}
type RecordRow = NonNullable<Awaited<ReturnType<typeof readBooking>>>;
function state(row: RecordRow, now: Date): BookingResult["state"] {
  if (
    row.status === "cancelled" ||
    row.status === "no_show" ||
    row.approval === "rejected" ||
    row.protection === "expired" ||
    (row.protection === "pending" && row.expiresAt && row.expiresAt <= now)
  )
    return "cancelled";
  if (row.approval === "pending") return "approval";
  if (row.payment === "succeeded") return "paid";
  if (row.payment === "failed") return "failed";
  if (row.payment || row.protection === "pending") return "payment";
  return "confirmed";
}
function result(row: RecordRow, now: Date): BookingResult {
  return { id: row.id, startsAt: row.startsAt.toISOString(), state: state(row, now), form: null };
}

export async function bookingStatus(
  deps: AppDeps,
  principal: Principal,
  id: string,
): Promise<BookingResult> {
  const row = await readBooking(deps.db, principal, id);
  if (!row) throw new DomainError("not_found", "Booking not found");
  return result(row, deps.now?.() ?? new Date());
}

export async function submitBooking(
  deps: AppDeps,
  principal: Principal,
  input: BookingSubmission,
): Promise<BookingResult> {
  clientId(principal);
  if (!input.accepted) throw new DomainError("validation_error", "Review the booking terms");
  const { requestId: id, serviceId, startsAt, staffId, method, review } = input;
  const request = authorizeAppointmentCreate(principal, {
    id,
    serviceIds: [serviceId],
    startsAt,
    staffId,
    professionalPreference: "specific",
  });
  const now = deps.now?.() ?? new Date();
  const gateway = await gatewayFor(deps);
  // Hold the normal scheduling lock until the booking, its order and its replay marker all commit.
  const previous = await deps.db.transaction(async (tx) => {
    await lockScheduling(tx);
    const existing = await readBooking(tx, principal, id);
    if (existing) return existing;
    const { offer, peakReview, serviceQuote } = await quote(deps, tx, input, gateway, now);
    if (offer.review !== review) throw changed();
    if (!offer.methods.includes(method)) throw unavailable();
    const booking = await createAppointment(
      tx,
      {
        ...request,
        peakPriceReview: peakReview ?? undefined,
        serviceQuotes: serviceQuote ? { [serviceId]: serviceQuote } : undefined,
        protectionAcceptedVersion: offer.policy?.version,
        protectionAcceptedTotalCents: offer.totalCents,
        protectionAcceptedDepositCents: offer.dueNowCents,
      },
      { userId: principal.userId, role: "client" },
      { now },
    );
    const protection = booking.protection;
    if (
      (booking.approvalState === "pending") !== offer.approvalRequired ||
      booking.services[0]?.priceCents !== offer.totalCents ||
      (offer.policy && offer.policy.version !== protection?.policyVersion)
    )
      throw changed();
    let paymentId: string | undefined;
    if (method !== "cash" && protection?.state !== "waived") {
      if (!gateway) throw unavailable();
      const sale = await createCheckoutInTransaction(
        tx,
        createCheckoutSchema.parse({ appointmentId: id, idempotencyKey: "elements-" + id }),
        principal,
        { now },
      );
      const amountCents = protection?.depositCents ?? sale.balanceCents;
      if (amountCents <= 0 || amountCents > offer.dueNowCents) throw changed();
      const started = await startPaymentInTransaction(
        tx,
        await saleRow(tx, sale.id, principal, true),
        {
          method: method === "bizum" ? "online_bizum" : "online_card",
          amountCents,
          idempotencyKey: "elements-" + id,
        },
        principal,
        { now, gateway, bizumEnabled: gateway.supportsBizum },
      );
      paymentId = started.payment.id;
    }
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action,
      entity: "appointment",
      entityId: id,
      metadata: { method, review, peakReview, paymentId, environment: gateway?.environment },
    });
    return null;
  });
  if (previous) {
    const meta = previous.metadata;
    if (meta.review !== review || meta.method !== method) throw conflict();
    const replay = await findAppointmentReplay(
      deps.db,
      {
        ...request,
        peakPriceReview: typeof meta.peakReview === "string" ? meta.peakReview : undefined,
      },
      principal.userId,
    );
    if (!replay) throw conflict();
  }
  const row = previous ?? (await readBooking(deps.db, principal, id));
  if (!row) throw conflict();
  const response = result(row, now);
  if (response.state !== "payment" || row.payment !== "pending" || !row.receipt || !row.paymentId)
    return response;
  if (
    !gateway ||
    gateway.provider !== row.provider ||
    gateway.environment !== row.metadata.environment
  )
    throw unavailable();
  const form = await resumeHostedPayment(
    deps.db,
    row.receipt,
    row.paymentId,
    principal,
    gateway,
    gateway.supportsBizum,
    now,
  );
  const parsed = hostedPaymentFormSchema.safeParse(form);
  if (!parsed.success) throw unavailable();
  return { ...response, form: parsed.data };
}
