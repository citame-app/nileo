/**
 * Treatment history and next-visit recommendations for the client care record. Desktop applies the
 * same rules (`apps/desktop/crates/core/src/care.rs`); keep them in step.
 */
import {
  type Appointment,
  type BodyMark,
  type BodyRegion,
  IPL_DEFAULT_INTERVAL_WEEKS,
  type IplSession,
} from "@sob/contracts";
import { addDaysLocal, localDateOf } from "~/lib/format";

/** Days from `from` to `to` (local dates). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export type Due = "overdue" | "soon" | "later" | "booked";

export interface TreatmentSummary {
  key: string;
  name: string;
  visits: number;
  first: string;
  last: string;
  /** Mean days between visits; null with fewer than two visits. */
  everyDays: number | null;
  /** Last visit plus the usual interval; null without an interval. */
  nextDue: string | null;
  /** The next booked visit including this treatment, if any. */
  booked: string | null;
  due: Due | null;
}

/** A treatment is due "soon" this many days before the suggested date. */
export const SOON_DAYS = 14;
export const IPL_SOON_DAYS = 7;

function dueOf(
  nextDue: string | null,
  booked: string | null,
  today: string,
  soon: number,
): Due | null {
  if (booked) return "booked";
  if (!nextDue) return null;
  const days = daysBetween(today, nextDue);
  if (days < 0) return "overdue";
  return days <= soon ? "soon" : "later";
}

/** Completed visits grouped by treatment, most recent first. */
export function treatmentHistory(
  appointments: readonly Appointment[],
  timeZone: string,
  today: string,
): TreatmentSummary[] {
  const groups = new Map<string, { name: string; dates: Set<string>; booked: string | null }>();
  const group = (service: Appointment["services"][number]) => {
    const key = service.serviceId ?? `name:${service.name.trim().toLocaleLowerCase()}`;
    const current = groups.get(key) ?? { name: service.name, dates: new Set(), booked: null };
    groups.set(key, current);
    return current;
  };
  for (const visit of appointments) {
    const date = localDateOf(visit.startsAt, timeZone);
    for (const service of visit.services) {
      if (visit.status === "completed") group(service).dates.add(date);
      else if (visit.status === "booked" && date >= today) {
        const entry = group(service);
        if (!entry.booked || date < entry.booked) entry.booked = date;
      }
    }
  }
  const out: TreatmentSummary[] = [];
  for (const [key, entry] of groups) {
    const dates = [...entry.dates].sort();
    const first = dates[0];
    const last = dates.at(-1);
    if (!first || !last) continue;
    const everyDays =
      dates.length > 1 ? Math.round(daysBetween(first, last) / (dates.length - 1)) : null;
    const nextDue = everyDays ? addDaysLocal(last, everyDays) : null;
    out.push({
      key,
      name: entry.name,
      visits: dates.length,
      first,
      last,
      everyDays,
      nextDue,
      booked: entry.booked,
      due: dueOf(nextDue, entry.booked, today, SOON_DAYS),
    });
  }
  return out.sort((a, b) => b.last.localeCompare(a.last) || a.name.localeCompare(b.name));
}

export interface IplZone {
  region: BodyRegion;
  sessions: number;
  first: string;
  last: IplSession;
  /** Mean weeks between sessions (one decimal); null with fewer than two sessions. */
  everyWeeks: number | null;
  /** Weeks planned after the last session (its own value or the region default). */
  intervalWeeks: number;
  nextDue: string;
  due: Due;
  /** Body notes in this region that light treatments must avoid. */
  avoid: number;
}

/** IPL sessions summarised per body region, most urgent first. */
export function iplZones(
  sessions: readonly IplSession[],
  marks: readonly BodyMark[],
  today: string,
): IplZone[] {
  const byRegion = new Map<BodyRegion, IplSession[]>();
  for (const session of sessions)
    byRegion.set(session.region, [...(byRegion.get(session.region) ?? []), session]);
  const out: IplZone[] = [];
  for (const [region, list] of byRegion) {
    const sorted = [...list].sort(
      (a, b) =>
        a.performedOn.localeCompare(b.performedOn) || a.createdAt.localeCompare(b.createdAt),
    );
    const first = sorted[0];
    const last = sorted.at(-1);
    if (!first || !last) continue;
    const dates = [...new Set(sorted.map((session) => session.performedOn))];
    const everyWeeks =
      dates.length > 1
        ? Math.round(
            (daysBetween(first.performedOn, last.performedOn) / (dates.length - 1) / 7) * 10,
          ) / 10
        : null;
    const intervalWeeks = last.nextWeeks ?? IPL_DEFAULT_INTERVAL_WEEKS[region];
    const nextDue = addDaysLocal(last.performedOn, intervalWeeks * 7);
    out.push({
      region,
      sessions: sorted.length,
      first: first.performedOn,
      last,
      everyWeeks,
      intervalWeeks,
      nextDue,
      due: dueOf(nextDue, null, today, IPL_SOON_DAYS) ?? "later",
      avoid: marks.filter((mark) => mark.region === region && mark.avoidIpl).length,
    });
  }
  return out.sort((a, b) => a.nextDue.localeCompare(b.nextDue) || a.region.localeCompare(b.region));
}

export type Recommendation =
  { kind: "ipl"; zone: IplZone } | { kind: "treatment"; treatment: TreatmentSummary };

const rank: Record<Due, number> = { overdue: 0, soon: 1, later: 2, booked: 3 };

/** What to offer next: IPL zones and repeated treatments, most urgent first. */
export function recommendations(
  zones: readonly IplZone[],
  treatments: readonly TreatmentSummary[],
): Recommendation[] {
  const items: { date: string; due: Due; item: Recommendation }[] = [
    ...zones.map((zone) => ({
      date: zone.nextDue,
      due: zone.due,
      item: { kind: "ipl", zone } as const,
    })),
    ...treatments.flatMap((treatment) =>
      treatment.due && treatment.nextDue
        ? [
            {
              date: treatment.booked ?? treatment.nextDue,
              due: treatment.due,
              item: { kind: "treatment", treatment } as const,
            },
          ]
        : [],
    ),
  ];
  return items
    .sort((a, b) => rank[a.due] - rank[b.due] || a.date.localeCompare(b.date))
    .map(({ item }) => item);
}

/** The defaults for a new IPL session in a region: the last session's parameters there. */
export function iplDefaults(
  sessions: readonly IplSession[],
  region: BodyRegion,
): Pick<IplSession, "filterNm" | "fluence" | "pulseMs" | "nextWeeks"> | null {
  const previous = sessions
    .filter((session) => session.region === region)
    .sort(
      (a, b) =>
        b.performedOn.localeCompare(a.performedOn) || b.createdAt.localeCompare(a.createdAt),
    )[0];
  if (!previous) return null;
  return {
    filterNm: previous.filterNm,
    fluence: previous.fluence,
    pulseMs: previous.pulseMs,
    nextWeeks: previous.nextWeeks,
  };
}
