/**
 * Processing time: the hands-off middle of a treatment, when the professional can look after
 * someone else. The same rules as the web editor and the API: whole minutes of initial work and
 * of processing, leaving at least one minute of final work inside the treatment's duration.
 */

export interface ProcessingDraft {
  enabled: boolean;
  before: string;
  minutes: string;
}

export interface ProcessingTime {
  startsAfterMinutes: number;
  minutes: number;
}

const MAX = 1438;

const whole = (text: string): number | null => {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 && value <= MAX ? value : null;
};

/**
 * The processing interval the draft describes: null when it is off, undefined when it can't be
 * saved with this duration (no final work left, or not whole positive minutes).
 */
export function processingOf(
  draft: ProcessingDraft,
  durationMinutes: number | null,
): ProcessingTime | null | undefined {
  if (!draft.enabled) return null;
  const startsAfterMinutes = whole(draft.before);
  const minutes = whole(draft.minutes);
  if (startsAfterMinutes === null || minutes === null || durationMinutes === null) return undefined;
  if (startsAfterMinutes + minutes >= durationMinutes) return undefined;
  return { startsAfterMinutes, minutes };
}

export const processingDraftOf = (processing: ProcessingTime | null | undefined) => ({
  enabled: Boolean(processing),
  before: processing ? String(processing.startsAfterMinutes) : "",
  minutes: processing ? String(processing.minutes) : "",
});

export const sameProcessing = (a: ProcessingTime | null, b: ProcessingTime | null | undefined) =>
  (a?.startsAfterMinutes ?? null) === (b?.startsAfterMinutes ?? null) &&
  (a?.minutes ?? null) === (b?.minutes ?? null);

export interface ProcessingRange {
  startsAt: string;
  endsAt: string;
  offsetMinutes: number;
  minutes: number;
}

interface TimedVisit {
  startsAt: string;
  endsAt: string;
  workWindows?: { offsetMinutes: number; endOffsetMinutes: number }[];
  services: {
    durationMinutes: number;
    bufferMinutes: number;
    processing?: ProcessingTime;
  }[];
}

/**
 * The processing intervals of a booked visit, from its frozen work plan (never the current
 * catalog). Mirrors the web calendar so both show the same times.
 */
export function processingRanges(visit: TimedVisit): ProcessingRange[] {
  const start = Date.parse(visit.startsAt);
  const total = (Date.parse(visit.endsAt) - start) / 60000;
  if (!Number.isFinite(start) || !Number.isFinite(total) || total <= 0) return [];
  const gaps: { offsetMinutes: number; minutes: number }[] = [];
  if (visit.workWindows) {
    const windows = visit.workWindows;
    if (
      !windows.length ||
      windows[0]?.offsetMinutes !== 0 ||
      windows.at(-1)?.endOffsetMinutes !== total
    )
      return [];
    let previous = 0;
    for (const window of windows) {
      if (
        !Number.isFinite(window.offsetMinutes) ||
        !Number.isFinite(window.endOffsetMinutes) ||
        window.offsetMinutes < previous ||
        window.endOffsetMinutes <= window.offsetMinutes ||
        window.endOffsetMinutes > total
      )
        return [];
      if (window.offsetMinutes > previous)
        gaps.push({ offsetMinutes: previous, minutes: window.offsetMinutes - previous });
      previous = window.endOffsetMinutes;
    }
  } else {
    let offset = 0;
    for (const service of visit.services) {
      const processing = service.processing;
      if (
        processing &&
        processing.startsAfterMinutes > 0 &&
        processing.minutes > 0 &&
        processing.startsAfterMinutes + processing.minutes < service.durationMinutes &&
        offset + service.durationMinutes + service.bufferMinutes <= total
      )
        gaps.push({
          offsetMinutes: offset + processing.startsAfterMinutes,
          minutes: processing.minutes,
        });
      offset += service.durationMinutes + service.bufferMinutes;
    }
  }
  return gaps.map((gap) => ({
    ...gap,
    startsAt: new Date(start + gap.offsetMinutes * 60000).toISOString(),
    endsAt: new Date(start + (gap.offsetMinutes + gap.minutes) * 60000).toISOString(),
  }));
}
