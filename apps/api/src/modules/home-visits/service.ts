import {
  HOME_VISIT_ZONES_MAX,
  type HomeVisitQuote,
  type HomeVisitRequest,
  type HomeVisitZone,
  type HomeVisitZones,
  permissionsFor,
  type UpsertHomeVisitZone,
} from "@sob/contracts";
import { type AppointmentHomeVisit, type Database, homeVisitZone, service } from "@sob/db";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { lockScheduling, type Tx } from "../../tx";

type Db = Database | Tx;
type ZoneRow = typeof homeVisitZone.$inferSelect;

const toZone = (row: ZoneRow): HomeVisitZone => ({
  id: row.id,
  name: row.name,
  postcodes: row.postcodes,
  feeCents: row.feeCents,
  travelMinutes: row.travelMinutes,
  active: row.active,
  sortOrder: row.sortOrder,
});

/** Zones in display order. Staff see them so they can quote a fee on the phone. */
export async function listZones(db: Db, p: Principal): Promise<HomeVisitZones> {
  const perms = permissionsFor(p.role, p.accessPreset);
  if (p.role === "client") throw new DomainError("forbidden", "Staff only");
  const rows = await db
    .select()
    .from(homeVisitZone)
    .orderBy(asc(homeVisitZone.sortOrder), asc(homeVisitZone.name));
  return { zones: rows.map(toZone), canManage: perms.manageSettings };
}

export async function createZone(db: Database, p: Principal, input: UpsertHomeVisitZone) {
  requirePermission(p, "manageSettings");
  await db.transaction(async (tx) => {
    await lockScheduling(tx);
    const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(homeVisitZone);
    if (Number(count?.n ?? 0) >= HOME_VISIT_ZONES_MAX)
      throw new DomainError("invalid_state", `Up to ${HOME_VISIT_ZONES_MAX} zones`);
    const [row] = await tx
      .insert(homeVisitZone)
      .values({ ...input, sortOrder: input.sortOrder ?? Number(count?.n ?? 0) })
      .returning();
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "home_visit_zone.create",
      entity: "home_visit_zone",
      entityId: row?.id ?? "",
      metadata: { name: input.name, feeCents: input.feeCents, travelMinutes: input.travelMinutes },
    });
  });
  return listZones(db, p);
}

export async function updateZone(
  db: Database,
  p: Principal,
  id: string,
  input: UpsertHomeVisitZone,
) {
  requirePermission(p, "manageSettings");
  await db.transaction(async (tx) => {
    await lockScheduling(tx);
    const [row] = await tx
      .update(homeVisitZone)
      .set({ ...input, updatedAt: new Date() })
      .where(eq(homeVisitZone.id, id))
      .returning({ id: homeVisitZone.id });
    if (!row) throw new DomainError("not_found", "Zone not found");
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "home_visit_zone.update",
      entity: "home_visit_zone",
      entityId: id,
      metadata: { name: input.name, feeCents: input.feeCents, travelMinutes: input.travelMinutes },
    });
  });
  return listZones(db, p);
}

/** Booked visits keep their frozen terms, so a zone can always be removed. */
export async function deleteZone(db: Database, p: Principal, id: string) {
  requirePermission(p, "manageSettings");
  await db.transaction(async (tx) => {
    await lockScheduling(tx);
    const [row] = await tx
      .delete(homeVisitZone)
      .where(eq(homeVisitZone.id, id))
      .returning({ name: homeVisitZone.name });
    if (!row) throw new DomainError("not_found", "Zone not found");
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "home_visit_zone.delete",
      entity: "home_visit_zone",
      entityId: id,
      metadata: { name: row.name },
    });
  });
  return listZones(db, p);
}

/** Active zone covering a postcode: the most specific (longest) prefix wins, then order. */
export async function zoneForPostcode(db: Db, postcode: string): Promise<ZoneRow | null> {
  const rows = await db
    .select()
    .from(homeVisitZone)
    .where(eq(homeVisitZone.active, true))
    .orderBy(asc(homeVisitZone.sortOrder), asc(homeVisitZone.name));
  let best: { row: ZoneRow; length: number } | null = null;
  for (const row of rows) {
    const length = Math.max(
      0,
      ...row.postcodes.filter((code) => postcode.startsWith(code)).map((code) => code.length),
    );
    if (length > (best?.length ?? 0)) best = { row, length };
  }
  return best?.row ?? null;
}

export async function offersHomeVisits(db: Db) {
  const [row] = await db
    .select({ id: homeVisitZone.id })
    .from(homeVisitZone)
    .where(eq(homeVisitZone.active, true))
    .limit(1);
  return { available: Boolean(row) };
}

export async function quoteHomeVisit(db: Db, postcode: string): Promise<HomeVisitQuote> {
  const zone = await zoneForPostcode(db, postcode);
  if (!zone)
    throw new DomainError("validation_error", "The salon does not travel to this postcode");
  return {
    postcode,
    zoneName: zone.name,
    feeCents: zone.feeCents,
    travelMinutes: zone.travelMinutes,
  };
}

/** Every booked service must be offered at home. */
export async function assertHomeServices(db: Db, serviceIds: string[]) {
  if (!serviceIds.length) return;
  const rows = await db
    .select({ id: service.id, homeVisit: service.homeVisit })
    .from(service)
    .where(inArray(service.id, serviceIds));
  if (rows.length !== new Set(serviceIds).size || rows.some((row) => !row.homeVisit))
    throw new DomainError("validation_error", "Some of these services are only done at the salon");
}

/** Resolves the terms of a home visit for booking; the snapshot freezes fee and zone. */
export async function resolveHomeVisit(
  db: Db,
  request: HomeVisitRequest,
  serviceIds: string[],
  requireQuote: boolean,
): Promise<{ snapshot: AppointmentHomeVisit; travelMinutes: number }> {
  await assertHomeServices(db, serviceIds);
  const zone = await zoneForPostcode(db, request.postcode);
  if (!zone)
    throw new DomainError("validation_error", "The salon does not travel to this postcode");
  if (
    requireQuote &&
    (request.zoneName !== zone.name ||
      request.feeCents !== zone.feeCents ||
      request.travelMinutes !== zone.travelMinutes)
  )
    throw new DomainError("version_conflict", "Review the current home visit terms before booking");
  return {
    snapshot: {
      address: request.address,
      postcode: request.postcode,
      zoneId: zone.id,
      zoneName: zone.name,
      feeCents: zone.feeCents,
    },
    travelMinutes: zone.travelMinutes,
  };
}

export const homeVisitView = (row: {
  homeVisit: AppointmentHomeVisit | null;
  travelMinutes: number;
}) =>
  row.homeVisit
    ? {
        address: row.homeVisit.address,
        postcode: row.homeVisit.postcode,
        zoneName: row.homeVisit.zoneName,
        feeCents: row.homeVisit.feeCents,
        travelMinutes: row.travelMinutes,
      }
    : null;

/** Receipt line for the travel fee of a home visit, if it has one. */
/** The travel fee is part of the service, so it carries the salon's service VAT. */
export function travelFeeLine(
  booking: { homeVisit: AppointmentHomeVisit | null },
  taxBasisPoints: number,
) {
  const visit = booking.homeVisit;
  if (!visit || visit.feeCents <= 0) return null;
  return {
    kind: "custom",
    description: `Desplazamiento a domicilio (${visit.zoneName})`,
    quantity: 1,
    unitAmountCents: visit.feeCents,
    taxBasisPoints,
  };
}
