import { createHash } from "node:crypto";
import {
  type CancellationFee,
  type CancellationFeeList,
  type cancellationFeeListQuerySchema,
  permissionsFor,
} from "@sob/contracts";
import {
  type appointment,
  cancellationFee,
  checkout,
  checkoutLine,
  checkoutPayment,
  type Database,
} from "@sob/db";
import { and, eq, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { getCheckoutInTransaction, requireOperator } from "../commerce/service";

type Booking = typeof appointment.$inferSelect;
type FeeRow = typeof cancellationFee.$inferSelect;
type ListQuery = z.infer<typeof cancellationFeeListQuerySchema>;

/** Receipt states in which the fee counts as collected. */
const COLLECTED = ["paid", "partially_refunded", "refunded"];

/**
 * Records the part of a late cancellation or no-show fee that the deposit did not cover.
 * Nothing is charged: the fee waits in "Por cobrar" until the counter collects or waives it.
 */
export async function recordCancellationFee(
  tx: Tx,
  booking: Booking,
  target: "cancelled" | "no_show",
  feeCents: number,
  coveredCents: number,
  actorUserId: string | null,
) {
  const amountCents = feeCents - coveredCents;
  if (amountCents <= 0) return;
  const [row] = await tx
    .insert(cancellationFee)
    .values({
      appointmentId: booking.id,
      clientId: booking.clientId,
      staffId: booking.staffId,
      kind: target === "no_show" ? "no_show" : "late_cancellation",
      feeCents,
      coveredCents,
      amountCents,
    })
    .onConflictDoNothing({ target: cancellationFee.appointmentId })
    .returning();
  if (!row) return;
  await recordAudit(tx, {
    actorUserId,
    action: "commerce.cancellation_fee_recorded",
    entity: "cancellation_fee",
    entityId: row.id,
    metadata: { appointmentId: booking.id, kind: row.kind, amountCents, coveredCents },
  });
}

function scopeFor(principal: Principal) {
  requireOperator(principal);
  const { allSales } = permissionsFor(principal.role, principal.accessPreset);
  return allSales ? sql`` : sql`and f.staff_id = ${principal.staffId ?? null}::uuid`;
}

type ViewRow = {
  id: string;
  appointment_id: string;
  client_id: string;
  client_name: string;
  staff_id: string | null;
  starts_at: Date | string;
  service_names: string[] | null;
  kind: CancellationFee["kind"];
  fee_cents: number;
  covered_cents: number;
  amount_cents: number;
  status: CancellationFee["status"];
  checkout_id: string | null;
  waiver_reason: string | null;
  waived_at: Date | string | null;
  created_at: Date | string;
};
const iso = (value: Date | string) => new Date(value).toISOString();
const toView = (row: ViewRow): CancellationFee => ({
  id: row.id,
  appointmentId: row.appointment_id,
  clientId: row.client_id,
  clientName: row.client_name,
  staffId: row.staff_id,
  startsAt: iso(row.starts_at),
  serviceNames: row.service_names ?? [],
  kind: row.kind,
  feeCents: row.fee_cents,
  coveredCents: row.covered_cents,
  amountCents: row.amount_cents,
  status: row.status,
  checkoutId: row.checkout_id,
  waiverReason: row.waiver_reason,
  waivedAt: row.waived_at ? iso(row.waived_at) : null,
  createdAt: iso(row.created_at),
});

async function selectFees(db: Database | Tx, where: ReturnType<typeof sql>) {
  const collected = sql.join(
    COLLECTED.map((status) => sql`${status}`),
    sql`, `,
  );
  const rows = await db.execute<ViewRow>(sql`
    select * from (
      select f.id, f.appointment_id, f.client_id, cp.name as client_name, f.staff_id,
        a.starts_at, f.kind, f.fee_cents, f.covered_cents, f.amount_cents,
        case when f.status = 'waived' then 'waived'
          when c.status::text in (${collected}) then 'paid'
          else 'pending' end as status,
        f.checkout_id, f.waiver_reason, f.waived_at, f.created_at,
        (select array_agg(aps.name order by aps.position) from appointment_service aps
          where aps.appointment_id = f.appointment_id) as service_names
      from cancellation_fee f
      join appointment a on a.id = f.appointment_id
      join client_profile cp on cp.id = client_root_id(f.client_id)
      left join checkout c on c.id = f.checkout_id
      where true ${where}
    ) fees
    order by created_at desc, id desc
    limit 500`);
  return [...rows].map((row) => toView(row as unknown as ViewRow));
}

export async function listCancellationFees(
  db: Database,
  query: ListQuery,
  principal: Principal,
): Promise<CancellationFeeList> {
  const scope = scopeFor(principal);
  const filters = sql`${scope}
    ${query.appointmentId ? sql`and f.appointment_id = ${query.appointmentId}::uuid` : sql``}
    ${query.clientId ? sql`and f.client_id in (select client_identity_ids(${query.clientId}::uuid))` : sql``}`;
  const fees = await db.transaction(async (tx) => selectFees(tx, filters), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
  return { fees: query.status === "pending" ? fees.filter((f) => f.status === "pending") : fees };
}

async function lockFee(tx: Tx, id: string, principal: Principal) {
  const scope = scopeFor(principal);
  const [row] = await tx
    .select()
    .from(cancellationFee)
    .where(eq(cancellationFee.id, id))
    .for("update");
  if (!row) throw new DomainError("not_found", "Cancellation fee not found");
  const [visible] = await selectFees(tx, sql`and f.id = ${id}::uuid ${scope}`);
  if (!visible) throw new DomainError("not_found", "Cancellation fee not found");
  return { row, view: visible };
}

async function linkedReceipt(tx: Tx, fee: FeeRow) {
  if (!fee.checkoutId) return null;
  const [row] = await tx
    .select()
    .from(checkout)
    .where(eq(checkout.id, fee.checkoutId))
    .for("update");
  return row && row.status !== "void" ? row : null;
}

/** Opens (once) the counter receipt that collects the fee; payment follows the usual flow. */
export async function chargeCancellationFee(
  db: Database,
  id: string,
  idempotencyKey: string,
  principal: Principal,
) {
  return db.transaction(async (tx) => {
    const { row, view } = await lockFee(tx, id, principal);
    if (view.status === "waived") throw new DomainError("invalid_state", "This fee was waived");
    const existing = await linkedReceipt(tx, row);
    if (existing)
      return {
        created: false,
        receipt: await getCheckoutInTransaction(tx, existing.id, principal),
      };
    const [receipt] = await tx
      .insert(checkout)
      .values({
        clientId: row.clientId,
        staffId: row.staffId,
        subtotalCents: row.amountCents,
        totalCents: row.amountCents,
        taxCents: 0,
        status: "open",
        createdBy: principal.userId,
        idempotencyKey,
        requestHash: createHash("sha256").update(`cancellation-fee:${row.id}`).digest("hex"),
      })
      .returning();
    if (!receipt) throw new Error("Fee receipt insert failed");
    // An indemnity for a service not provided is outside the scope of VAT: no tax on the line.
    await tx.insert(checkoutLine).values({
      checkoutId: receipt.id,
      kind: "cancellation_fee",
      staffId: row.staffId,
      description: row.kind === "no_show" ? "Tasa por no presentarse" : "Tasa de cancelación",
      quantity: 1,
      unitAmountCents: row.amountCents,
      taxBasisPoints: 0,
    });
    await tx
      .update(cancellationFee)
      .set({ checkoutId: receipt.id, updatedAt: new Date() })
      .where(eq(cancellationFee.id, row.id));
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.cancellation_fee_charge_started",
      entity: "cancellation_fee",
      entityId: row.id,
      metadata: { checkoutId: receipt.id, amountCents: row.amountCents },
    });
    return { created: true, receipt: await getCheckoutInTransaction(tx, receipt.id, principal) };
  });
}

/** "Omitir tasa": needs refund access and a reason. An unpaid counter receipt is voided. */
export async function waiveCancellationFee(
  db: Database,
  id: string,
  reason: string,
  principal: Principal,
) {
  requirePermission(principal, "refunds");
  return db.transaction(async (tx) => {
    const { row, view } = await lockFee(tx, id, principal);
    if (view.status === "waived") return view;
    if (view.status === "paid")
      throw new DomainError("invalid_state", "A collected fee is refunded, not waived");
    const receipt = await linkedReceipt(tx, row);
    if (receipt) {
      const [attempt] = await tx
        .select({ id: checkoutPayment.id })
        .from(checkoutPayment)
        .where(
          and(eq(checkoutPayment.checkoutId, receipt.id), ne(checkoutPayment.status, "failed")),
        )
        .limit(1);
      if (attempt)
        throw new DomainError("invalid_state", "Resolve the payment on the fee receipt first");
      await tx.update(checkout).set({ status: "void" }).where(eq(checkout.id, receipt.id));
    }
    const now = new Date();
    await tx
      .update(cancellationFee)
      .set({
        status: "waived",
        waiverReason: reason,
        waivedBy: principal.userId,
        waivedAt: now,
        updatedAt: now,
      })
      .where(eq(cancellationFee.id, row.id));
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.cancellation_fee_waived",
      entity: "cancellation_fee",
      entityId: row.id,
      metadata: { reason, amountCents: row.amountCents, appointmentId: row.appointmentId },
    });
    const [updated] = await selectFees(tx, sql`and f.id = ${id}::uuid`);
    if (!updated) throw new Error("Waived fee vanished");
    return updated;
  });
}
