import { createHmac } from "node:crypto";
import { appointment, cloudVisit, type Database, integrationApiKey, user } from "@sob/db";
import { and, eq, isNull, lt, sql } from "drizzle-orm";

export async function publishVisitChange(
  db: Database,
  row: { id: string; version: number; hash: string },
  send: typeof fetch,
) {
  const body = JSON.stringify({ id: row.id, version: row.version, at: Date.now() });
  const signature = createHmac("sha256", Buffer.from(row.hash, "hex"))
    .update("citame-event-v1." + body)
    .digest("hex");
  const res = await send("https://nileo.app/api/events", {
    method: "POST",
    headers: { "content-type": "application/json", "x-citame-signature": signature },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(7000),
  });
  if (res.ok)
    await db
      .update(cloudVisit)
      .set({ delivered: row.version })
      .where(and(eq(cloudVisit.appointmentId, row.id), lt(cloudVisit.delivered, row.version)));
  return res.ok;
}

export async function publishChanges(db: Database, send: typeof fetch = fetch) {
  const version = sql<number>`coalesce((select sum(a.version)::int from appointment_visit_part vp join appointment a on a.id=vp.appointment_id where vp.visit_id=${appointment.id}),${appointment.version})`;
  const changes = await db
    .select({ id: appointment.id, version, hash: integrationApiKey.keyHash })
    .from(cloudVisit)
    .innerJoin(appointment, eq(appointment.id, cloudVisit.appointmentId))
    .innerJoin(integrationApiKey, eq(integrationApiKey.id, cloudVisit.keyId))
    .innerJoin(user, eq(integrationApiKey.createdBy, user.id))
    .where(
      and(
        sql`${version}>${cloudVisit.delivered}`,
        eq(integrationApiKey.cloud, true),
        isNull(integrationApiKey.revokedAt),
        eq(user.role, "owner"),
      ),
    )
    .limit(10);
  await Promise.allSettled(changes.map((row) => publishVisitChange(db, row, send)));
}
export function startCloudEvents(db: Database) {
  let current: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!current)
      current = publishChanges(db)
        .catch(() => console.warn("Cloud delivery unavailable"))
        .finally(() => {
          current = undefined;
        });
  }, 15000);
  return {
    stop: async () => {
      clearInterval(timer);
      await current;
    },
  };
}
