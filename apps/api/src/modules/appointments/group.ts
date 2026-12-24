import { createHash } from "node:crypto";
import type { GroupBookingRequest, GroupBookingResponse } from "@sob/contracts";
import { appointment, auditLog, clientProfile, type Database } from "@sob/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { protectionView } from "../booking-protection/value";
import { loadBookingPrices } from "./pricing";
import { type Actor, createAppointment, loadSnapshots, toAppointment } from "./service";

/** The appointments of a group booking, in booking order. */
export async function loadGroupBooking(db: Database | Tx, groupBookingId: string) {
  const joined = await db
    .select({ row: appointment, clientName: clientProfile.name })
    .from(appointment)
    .innerJoin(clientProfile, eq(clientProfile.id, appointment.clientId))
    .where(and(eq(appointment.groupBookingId, groupBookingId), isNull(appointment.deletedAt)))
    .orderBy(asc(appointment.createdAt), asc(appointment.id));
  const rows = joined.map((r) => r.row);
  const names = new Map(joined.map((r) => [r.row.id, r.clientName]));
  const snapshots = await loadSnapshots(
    db,
    rows.map((row) => row.id),
  );
  const prices = await loadBookingPrices(
    db,
    rows.map((row) => row.id),
  );
  return Promise.all(
    rows.map(async (row) => ({
      ...toAppointment(row, snapshots.get(row.id) ?? []),
      clientName: row.attendeeName ?? names.get(row.id),
      protection: await protectionView(db, row.id),
      ...(prices.has(row.id) ? { bookingPrice: prices.get(row.id) } : {}),
    })),
  );
}

/**
 * Books several people together at the same time ("reserva de grupo"). Each guest gets an
 * ordinary appointment with their own client, professional and services, validated exactly like
 * a single booking; they share `groupBookingId`. All of them are written in one transaction, so
 * the group is booked whole or not at all. Repeating a request with the same id returns it.
 */
export async function createGroupBooking(
  db: Database,
  request: GroupBookingRequest,
  actor: Actor,
  now: Date,
): Promise<GroupBookingResponse> {
  const groupId = request.id.toLowerCase();
  const requestFingerprint = createHash("sha256")
    .update(JSON.stringify({ ...request, id: groupId }))
    .digest("hex");
  const appointments = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`appointment-group:${groupId}`},0))`,
    );
    const [prior] = await tx
      .select({ actor: auditLog.actorUserId, metadata: auditLog.metadata })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entity, "appointment_group"),
          eq(auditLog.entityId, groupId),
          eq(auditLog.action, "appointment.group_create"),
        ),
      )
      .limit(1);
    const existing = await loadGroupBooking(tx, groupId);
    if (prior || existing.length) {
      if (
        prior?.actor !== actor.userId ||
        prior.metadata.requestFingerprint !== requestFingerprint ||
        existing.length !== request.guests.length ||
        existing.some((a) => Date.parse(a.startsAt) !== Date.parse(request.startsAt))
      )
        throw new DomainError(
          "booking_intent_conflict",
          "This group booking identifier already holds a different group",
        );
      return existing;
    }
    const created = [];
    for (const guest of request.guests) {
      created.push(
        await createAppointment(
          tx,
          {
            ...(guest.id ? { id: guest.id } : {}),
            staffId: guest.staffId,
            serviceIds: guest.serviceIds,
            startsAt: request.startsAt,
            ...(guest.clientId ? { clientId: guest.clientId } : { client: guest.client }),
            ...(guest.notes ? { notes: guest.notes } : {}),
            ...(request.clientMessage ? { clientMessage: request.clientMessage } : {}),
            ...(request.override ? { override: true } : {}),
            ...(request.overbook ? { overbook: true } : {}),
          },
          actor,
          { now, groupBookingId: request.id },
        ),
      );
    }
    await recordAudit(tx, {
      actorUserId: actor.userId,
      action: "appointment.group_create",
      entity: "appointment_group",
      entityId: groupId,
      metadata: {
        requestFingerprint,
        startsAt: request.startsAt,
        appointmentIds: created.map((a) => a.id),
        guests: created.length,
        ...(created.some((a) => a.overbooked) ? { overbooked: true } : {}),
        ...(actor.via ? { via: actor.via } : {}),
      },
    });
    return created;
  });
  return { groupBookingId: request.id, appointments };
}
