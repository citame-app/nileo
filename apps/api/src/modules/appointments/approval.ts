import type {
  Appointment,
  ApprovalDecision,
  PendingApproval,
  PendingApprovalsResponse,
} from "@sob/contracts";
import {
  appointment,
  appointmentService,
  clientProfile,
  type Database,
  staffProfile,
} from "@sob/db";
import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { DomainError } from "../../errors";
import { scheduleNewAppointment } from "../../notifications/outbox";
import { rootLogger } from "../../observability/logger";
import { protectionView } from "../booking-protection/value";
import { enqueueNoticePush } from "../push/service";
import { loadBookingPrices } from "./pricing";
import { type Actor, loadSnapshots, toAppointment, updateAppointment } from "./service";

/** At most this many pending bookings are listed; the badge still counts every one. */
const PENDING_LIST_LIMIT = 200;
/** Expired pending bookings rejected per worker tick. */
const EXPIRY_BATCH = 50;

const pendingWhere = (staffId?: string) =>
  and(
    eq(appointment.approvalState, "pending"),
    eq(appointment.status, "booked"),
    isNull(appointment.deletedAt),
    staffId ? eq(appointment.staffId, staffId) : undefined,
  );

/**
 * Online bookings waiting for the salon, soonest first. `staffId` narrows the list to one
 * calendar for staff who only see their own.
 */
export async function listPendingApprovals(
  db: Database,
  scope: { staffId?: string } = {},
): Promise<PendingApprovalsResponse> {
  const where = pendingWhere(scope.staffId);
  const [rows, [totals]] = await Promise.all([
    db
      .select({
        row: appointment,
        clientName: clientProfile.name,
        staffName: staffProfile.displayName,
      })
      .from(appointment)
      .innerJoin(clientProfile, eq(clientProfile.id, appointment.clientId))
      .innerJoin(staffProfile, eq(staffProfile.id, appointment.staffId))
      .where(where)
      .orderBy(asc(appointment.startsAt), asc(appointment.id))
      .limit(PENDING_LIST_LIMIT),
    db.select({ total: sql<number>`count(*)::int` }).from(appointment).where(where),
  ]);
  const ids = rows.map((r) => r.row.id);
  const names = ids.length
    ? await db
        .select({
          appointmentId: appointmentService.appointmentId,
          name: appointmentService.name,
          position: appointmentService.position,
        })
        .from(appointmentService)
        .where(inArray(appointmentService.appointmentId, ids))
        .orderBy(asc(appointmentService.position))
    : [];
  return {
    entries: rows.map(
      ({ row, clientName, staffName }): PendingApproval => ({
        id: row.id,
        version: row.version,
        staffId: row.staffId,
        staffName,
        clientId: row.clientId,
        clientName: row.attendeeName ? `${row.attendeeName} (${clientName})` : clientName,
        startsAt: row.startsAt.toISOString(),
        endsAt: row.endsAt.toISOString(),
        serviceNames: names.filter((n) => n.appointmentId === row.id).map((n) => n.name),
        customerComment: row.customerComment,
        expiresAt: row.approvalExpiresAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
      }),
    ),
    total: totals?.total ?? 0,
  };
}

/** Who may decide on a pending booking: the staff scope check happens in the route. */
async function loadPending(db: Database, id: string) {
  const [row] = await db
    .select()
    .from(appointment)
    .where(and(eq(appointment.id, id), isNull(appointment.deletedAt)));
  if (!row) throw new DomainError("not_found", `Appointment ${id} not found`);
  return row;
}

export async function getApprovalOwnership(db: Database, id: string) {
  const row = await loadPending(db, id);
  return { staffId: row.staffId };
}

/**
 * Accepts or rejects a pending online booking. Accepting confirms it to the client (with the
 * optional message); rejecting cancels it and tells the client, with the message as the note.
 */
export async function decideApproval(
  db: Database,
  id: string,
  decision: ApprovalDecision,
  actor: Actor,
  clock: () => Date,
): Promise<Appointment> {
  const current = await loadPending(db, id);
  if (current.version !== decision.version)
    throw new DomainError(
      "version_conflict",
      "The appointment was modified by someone else; reload and try again",
    );
  if (current.approvalState !== "pending" || current.status !== "booked")
    throw new DomainError("invalid_state", "This booking is no longer waiting for confirmation");
  if (decision.decision === "reject")
    return rejectPending(db, current, actor, clock(), decision.message);

  const row = await db.transaction(async (tx) => {
    const target = and(
      eq(appointment.id, id),
      eq(appointment.version, decision.version),
      pendingWhere(),
    );
    const [pending] = await tx
      .select({ expiresAt: appointment.approvalExpiresAt })
      .from(appointment)
      .where(target)
      .for("update");
    if (!pending)
      throw new DomainError(
        "version_conflict",
        "The appointment was modified by someone else; reload and try again",
      );
    const now = clock();
    if (pending.expiresAt && pending.expiresAt <= now)
      throw new DomainError("invalid_state", "This booking approval has expired");
    const [updated] = await tx
      .update(appointment)
      .set({
        approvalState: "accepted",
        approvalExpiresAt: null,
        ...(decision.message ? { clientMessage: decision.message } : {}),
        version: sql`${appointment.version} + 1`,
      })
      .where(eq(appointment.id, id))
      .returning();
    if (!updated) throw new Error("Missing locked appointment");
    const noticeId = await recordAudit(tx, {
      actorUserId: actor.userId,
      action: "appointment.approval_accept",
      entity: "appointment",
      entityId: id,
      metadata: {
        startsAt: updated.startsAt.toISOString(),
        staffId: updated.staffId,
        ...(decision.message ? { messageSent: true } : {}),
        ...(actor.via ? { via: actor.via } : {}),
      },
    });
    await enqueueNoticePush(tx, {
      id: noticeId,
      action: "appointment.approval_accept",
      actorUserId: actor.userId,
      appointmentId: id,
      staffId: updated.staffId,
      now,
    });
    // An unpaid deposit confirms the booking to the client once it is paid.
    const protection = await protectionView(tx, id);
    if (protection?.state !== "pending") await scheduleNewAppointment(tx, updated, now);
    return updated;
  });
  const snapshots = (await loadSnapshots(db, [id])).get(id) ?? [];
  const protection = await protectionView(db, id);
  const bookingPrice = (await loadBookingPrices(db, [id])).get(id);
  return {
    ...toAppointment(row, snapshots),
    ...(protection ? { protection } : {}),
    ...(bookingPrice ? { bookingPrice } : {}),
  };
}

/** Cancels a pending booking through the normal cancellation path, then marks it rejected. */
async function rejectPending(
  db: Database,
  current: typeof appointment.$inferSelect,
  actor: Actor | undefined,
  now: Date,
  message: string | undefined,
  expired = false,
): Promise<Appointment> {
  return db.transaction(async (tx) => {
    const cancelled = await updateAppointment(
      tx,
      current.id,
      {
        version: current.version,
        status: "cancelled",
        ...(message ? { cancellationNote: message } : {}),
      },
      actor,
      { now, rejectApproval: true },
    );
    await recordAudit(tx, {
      actorUserId: actor?.userId ?? null,
      action: expired ? "appointment.approval_expire" : "appointment.approval_reject",
      entity: "appointment",
      entityId: current.id,
      metadata: {
        startsAt: current.startsAt.toISOString(),
        staffId: current.staffId,
        ...(message ? { messageSent: true } : {}),
        ...(actor?.via ? { via: actor.via } : {}),
      },
    });
    return cancelled;
  });
}

/** Rejects pending online bookings whose confirmation window has passed. Returns how many. */
export async function expirePendingApprovals(db: Database, now: Date): Promise<number> {
  const due = await db
    .select()
    .from(appointment)
    .where(and(pendingWhere(), lte(appointment.approvalExpiresAt, now)))
    .orderBy(asc(appointment.approvalExpiresAt))
    .limit(EXPIRY_BATCH);
  let expired = 0;
  for (const row of due) {
    try {
      await rejectPending(db, row, undefined, now, undefined, true);
      expired += 1;
    } catch (error) {
      // Someone decided (or changed it) meanwhile; the next tick sees the new state.
      if (!(error instanceof DomainError)) throw error;
    }
  }
  return expired;
}

/** Background loop of the API and the worker; safe across replicas (versioned updates). */
export function startApprovalExpiry(db: Database, now: () => Date = () => new Date()) {
  let stopped = false;
  let running: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    if (stopped) return;
    running = expirePendingApprovals(db, now())
      .catch((error) => rootLogger.error("approval expiry failed", { err: error }))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, 60_000);
      });
  };
  timer = setTimeout(tick, 1500);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
