import type { Database } from "./client";
import { salonSettings, service, serviceStaff, staffProfile, workingHours } from "./schema";

/**
 * SAMPLE DATA ONLY. Generic placeholder salon content for development and demos; it is not
 * real business data. Rows use fixed UUIDv7-shaped ids and `ON CONFLICT DO NOTHING`, so the
 * seed is idempotent and never overwrites edits made after the first run.
 */

const id = (n: number) => `0198f5a0-7b1c-7000-8000-${n.toString(16).padStart(12, "0")}`;

const SERVICES = [
  {
    id: id(0x101),
    name: "Corte de pelo",
    durationMinutes: 45,
    bufferMinutes: 15,
    priceCents: 2_500,
  },
  {
    id: id(0x102),
    name: "Secado",
    durationMinutes: 30,
    bufferMinutes: 10,
    priceCents: 1_800,
  },
  {
    id: id(0x103),
    name: "Coloración",
    durationMinutes: 90,
    bufferMinutes: 15,
    priceCents: 5_500,
  },
  {
    id: id(0x104),
    name: "Manicura",
    durationMinutes: 45,
    bufferMinutes: 10,
    priceCents: 1_800,
  },
  {
    id: id(0x105),
    name: "Pedicura",
    durationMinutes: 60,
    bufferMinutes: 10,
    priceCents: 2_800,
  },
  {
    id: id(0x106),
    name: "Diseño de cejas",
    durationMinutes: 20,
    bufferMinutes: 5,
    priceCents: 1_000,
  },
] as const;

const STAFF = [
  { id: id(0x201), displayName: "Stylist A", serviceIds: SERVICES.slice(0, 3).map((s) => s.id) },
  { id: id(0x202), displayName: "Stylist B", serviceIds: SERVICES.slice(3).map((s) => s.id) },
] as const;

const WEEKDAYS = [1, 2, 3, 4, 5]; // Monday to Friday

export async function seedSampleData(db: Database): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(salonSettings)
      .values({
        id: 1,
        name: "Nileo",
        timezone: "Europe/Madrid",
        slotGranularityMinutes: 15,
        minNoticeMinutes: 60,
        maxDaysAhead: 60,
      })
      .onConflictDoNothing();

    await tx
      .insert(service)
      .values(SERVICES.map((s) => ({ ...s, currency: "EUR", description: null })))
      .onConflictDoNothing();

    await tx
      .insert(staffProfile)
      .values(STAFF.map((s) => ({ id: s.id, displayName: s.displayName })))
      .onConflictDoNothing();

    await tx
      .insert(serviceStaff)
      .values(
        STAFF.flatMap((member, m) =>
          member.serviceIds.map((serviceId, i) => ({
            id: id(0x300 + m * 0x10 + i),
            serviceId,
            staffId: member.id,
          })),
        ),
      )
      .onConflictDoNothing();

    await tx
      .insert(workingHours)
      .values(
        STAFF.flatMap((member, m) =>
          WEEKDAYS.map((weekday) => ({
            id: id(0x400 + m * 0x10 + weekday),
            staffId: member.id,
            weekday,
            startTime: "09:00",
            endTime: "18:00",
          })),
        ),
      )
      .onConflictDoNothing();
  });
}
