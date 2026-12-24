import { describe, expect, test } from "nsh/test";
import { processingDraftOf, processingOf, processingRanges, sameProcessing } from "./processing";

describe("processing time", () => {
  test("off is no interval, whatever the fields say", () => {
    expect(processingOf({ enabled: false, before: "x", minutes: "" }, 90)).toBe(null);
  });

  test("leaves at least one minute of final work", () => {
    const draft = { enabled: true, before: "30", minutes: "30" };
    expect(processingOf(draft, 90)).toEqual({ startsAfterMinutes: 30, minutes: 30 });
    expect(processingOf(draft, 61)).toEqual({ startsAfterMinutes: 30, minutes: 30 });
    expect(processingOf(draft, 60)).toBe(undefined);
    expect(processingOf(draft, null)).toBe(undefined);
  });

  test("takes only whole positive minutes", () => {
    expect(processingOf({ enabled: true, before: "0", minutes: "10" }, 90)).toBe(undefined);
    expect(processingOf({ enabled: true, before: "10", minutes: "2.5" }, 90)).toBe(undefined);
    expect(processingOf({ enabled: true, before: "", minutes: "10" }, 90)).toBe(undefined);
  });

  test("a saved interval round-trips through the draft", () => {
    const saved = { startsAfterMinutes: 20, minutes: 25 };
    const draft = processingDraftOf(saved);
    expect(sameProcessing(processingOf(draft, 60) ?? null, saved)).toBe(true);
    expect(sameProcessing(null, undefined)).toBe(true);
    expect(sameProcessing(null, saved)).toBe(false);
  });

  test("appointment ranges follow the frozen work plan", () => {
    const visit = {
      startsAt: "2026-12-10T10:00:00.000Z",
      endsAt: "2026-12-10T11:30:00.000Z",
      workWindows: [
        { offsetMinutes: 0, endOffsetMinutes: 30 },
        { offsetMinutes: 60, endOffsetMinutes: 90 },
      ],
      services: [{ durationMinutes: 90, bufferMinutes: 0 }],
    };
    expect(processingRanges(visit)).toEqual([
      {
        offsetMinutes: 30,
        minutes: 30,
        startsAt: "2026-12-10T10:30:00.000Z",
        endsAt: "2026-12-10T11:00:00.000Z",
      },
    ]);
  });

  test("without a work plan, the services' own intervals are used", () => {
    const visit = {
      startsAt: "2026-12-10T10:00:00.000Z",
      endsAt: "2026-12-10T11:40:00.000Z",
      services: [
        { durationMinutes: 30, bufferMinutes: 10 },
        {
          durationMinutes: 60,
          bufferMinutes: 0,
          processing: { startsAfterMinutes: 15, minutes: 20 },
        },
      ],
    };
    expect(processingRanges(visit).map((r) => [r.offsetMinutes, r.minutes])).toEqual([[55, 20]]);
  });
});
