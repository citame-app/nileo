import type { SQL } from "bun";

export type RefusedSlot = { staffId: string; startsAt: string; endsAt: string };

// Run the same invariants on the live PostgreSQL test database or the restored Worker export.
export async function checkChaos(sql: SQL, refused: RefusedSlot[], failures: string[] = []) {
  for (const slot of refused) {
    // Only fine if someone else really is there now.
    const [row] = await sql`
      select count(*)::int as n from appointment
      where staff_id = ${slot.staffId}::uuid and status <> 'cancelled' and deleted_at is null
        and tstzrange(starts_at, ends_at, '[)')
         && tstzrange(${slot.startsAt}::timestamptz, ${slot.endsAt}::timestamptz, '[)')`;
    if (row.n === 0)
      failures.push(`freed slot ${slot.staffId} ${slot.startsAt} refused with nobody in it`);
  }
  const [checks] = await sql`
  select
    (select count(*)::int from staff_reservation a join staff_reservation b
       on a.staff_id = b.staff_id and a.unit_index = b.unit_index and a.id < b.id
      and a.active and b.active
      and tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(b.starts_at, b.ends_at, '[)')) as overlaps,
    (select count(*)::int from staff_reservation r join staff_profile s on s.id = r.staff_id
      where r.active and r.ends_at > s.capacity_effective_at and r.unit_index >= s.max_concurrent) as above_capacity,
    (select count(*)::int from staff_reservation r join appointment ap on ap.id = r.appointment_id
      where r.active and (ap.status = 'cancelled' or ap.deleted_at is not null)) as cancelled_still_holding,
    (select count(*)::int from appointment ap where ap.status <> 'cancelled' and ap.deleted_at is null
      and ap.starts_at > now()
      and not exists (select 1 from staff_reservation r where r.appointment_id = ap.id and r.active)) as live_without_reservation,
    -- A move must replace the reminders, not add a second set (a notes edit keeps them as they are).
    (select count(*)::int from (select appointment_id, kind, channel from reminder
      where status = 'pending' group by 1, 2, 3 having count(*) > 1) d) as duplicate_reminders,
    (select count(*)::int from reminder rm join appointment ap on ap.id = rm.appointment_id
      where rm.status = 'pending' and rm.kind in ('reminder_24h', 'reminder_2h')
        and rm.scheduled_for >= ap.starts_at) as reminders_after_start,
    (select count(*)::int from reminder rm join appointment ap on ap.id = rm.appointment_id
      where rm.status = 'pending' and rm.kind in ('reminder_24h', 'reminder_2h')
        and ap.status = 'cancelled') as reminders_for_cancelled,
    (select count(*)::int from appointment where status <> 'cancelled' and deleted_at is null) as live,
    (select count(*)::int from appointment where status = 'cancelled') as cancelled`;
  console.log(JSON.stringify(checks));

  const broken = [
    checks.overlaps && `${checks.overlaps} overlapping reservations`,
    checks.above_capacity && `${checks.above_capacity} reservations above staff capacity`,
    checks.cancelled_still_holding &&
      `${checks.cancelled_still_holding} cancelled still holding time`,
    checks.live_without_reservation &&
      `${checks.live_without_reservation} live without reservation`,
    checks.duplicate_reminders &&
      `${checks.duplicate_reminders} appointments with two pending reminders of a kind`,
    checks.reminders_after_start &&
      `${checks.reminders_after_start} reminders after the appointment starts`,
    checks.reminders_for_cancelled && `${checks.reminders_for_cancelled} reminders for cancelled`,
  ].filter(Boolean);
  if (failures.length || broken.length) {
    console.error("FAIL");
    for (const line of [...broken, ...failures]) console.error(`  ${line}`);
    throw new Error("Load test failed");
  }
  console.log("OK: every answer expected, no overlaps, nothing duplicated, freed time reusable");
}
