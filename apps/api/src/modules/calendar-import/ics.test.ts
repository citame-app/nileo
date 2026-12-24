import { describe, expect, test } from "bun:test";
import { parseBusy } from "./ics";

const MADRID = "Europe/Madrid";
const window = { from: new Date("2026-03-01T00:00:00Z"), to: new Date("2026-06-01T00:00:00Z") };
const feed = (...events: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
    ...events.flatMap((e) => ["BEGIN:VEVENT", ...e.trim().split("\n"), "END:VEVENT"]),
    "END:VCALENDAR",
  ].join("\r\n");
const parse = (text: string, extra: Partial<Parameters<typeof parseBusy>[1]> = {}) =>
  parseBusy(text, { timeZone: MADRID, ...window, ...extra });
const iso = (blocks: { startsAt: Date; endsAt: Date }[]) =>
  blocks.map((b) => `${b.startsAt.toISOString()}/${b.endsAt.toISOString()}`);

describe("parseBusy", () => {
  test("reads UTC, zoned and floating times and keeps nothing but the times", () => {
    const parsed = parse(
      feed(
        "UID:a\nDTSTART:20260310T090000Z\nDTEND:20260310T100000Z\nSUMMARY:Médico privado",
        "UID:b\nDTSTART;TZID=America/New_York:20260311T090000\nDTEND;TZID=America/New_York:20260311T093000",
        "UID:c\nDTSTART:20260312T090000\nDURATION:PT45M",
      ),
    );
    expect(iso(parsed.busy)).toEqual([
      "2026-03-10T09:00:00.000Z/2026-03-10T10:00:00.000Z",
      "2026-03-11T13:00:00.000Z/2026-03-11T13:30:00.000Z",
      // Floating times are read in the salon's timezone (CET, UTC+1).
      "2026-03-12T08:00:00.000Z/2026-03-12T08:45:00.000Z",
    ]);
    expect(JSON.stringify(parsed)).not.toContain("Médico");
  });

  test("all-day events block whole salon days; free, cancelled and out-of-window ones are skipped", () => {
    const parsed = parse(
      feed(
        "UID:a\nDTSTART;VALUE=DATE:20260401\nDTEND;VALUE=DATE:20260403",
        "UID:b\nDTSTART;VALUE=DATE:20260405\nDTEND;VALUE=DATE:20260406\nTRANSP:TRANSPARENT",
        "UID:c\nDTSTART:20260410T090000Z\nDTEND:20260410T100000Z\nSTATUS:CANCELLED",
        "UID:d\nDTSTART:20270110T090000Z\nDTEND:20270110T100000Z",
      ),
    );
    // Madrid is on summer time (UTC+2) from 29 March.
    expect(iso(parsed.busy)).toEqual(["2026-03-31T22:00:00.000Z/2026-04-02T22:00:00.000Z"]);
  });

  test("weekly rules keep local time across the change to summer time, minus exceptions", () => {
    const parsed = parse(
      feed(
        `UID:yoga
DTSTART;TZID=Europe/Madrid:20260316T180000
DTEND;TZID=Europe/Madrid:20260316T190000
RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6
EXDATE;TZID=Europe/Madrid:20260318T180000`,
        // The 25 March session moved to the morning.
        `UID:yoga
RECURRENCE-ID;TZID=Europe/Madrid:20260325T180000
DTSTART;TZID=Europe/Madrid:20260325T100000
DTEND;TZID=Europe/Madrid:20260325T110000`,
      ),
    );
    expect(iso(parsed.busy)).toEqual([
      "2026-03-16T17:00:00.000Z/2026-03-16T18:00:00.000Z",
      "2026-03-23T17:00:00.000Z/2026-03-23T18:00:00.000Z",
      "2026-03-25T09:00:00.000Z/2026-03-25T10:00:00.000Z",
      "2026-03-30T16:00:00.000Z/2026-03-30T17:00:00.000Z",
      "2026-04-01T16:00:00.000Z/2026-04-01T17:00:00.000Z",
    ]);
  });

  test("monthly and yearly rules, UNTIL and old series that still repeat", () => {
    const parsed = parse(
      feed(
        // Last Friday of each month until 20 April.
        `UID:m
DTSTART:20260130T150000Z
DTEND:20260130T160000Z
RRULE:FREQ=MONTHLY;BYDAY=-1FR;UNTIL=20260420T000000Z`,
        // A daily series started years ago only shows its times inside the window.
        `UID:d
DTSTART;TZID=Europe/Madrid:20180101T070000
DTEND;TZID=Europe/Madrid:20180101T073000
RRULE:FREQ=DAILY;INTERVAL=30`,
        `UID:y
DTSTART;VALUE=DATE:20200515
RRULE:FREQ=YEARLY`,
      ),
    );
    const blocks = iso(parsed.busy);
    expect(blocks).toContain("2026-03-27T15:00:00.000Z/2026-03-27T16:00:00.000Z");
    expect(blocks).not.toContain("2026-04-24T15:00:00.000Z/2026-04-24T16:00:00.000Z");
    expect(blocks).toContain("2026-05-14T22:00:00.000Z/2026-05-15T22:00:00.000Z");
    expect(
      blocks.filter((b) => b.includes("T05:00:00.000Z") || b.includes("T06:00:00.000Z")).length,
    ).toBe(3);
  });

  test("unknown rules count only their first time, and the feed size is capped", () => {
    const odd = parse(
      feed(
        "UID:x\nDTSTART:20260302T090000Z\nDTEND:20260302T100000Z\nRRULE:FREQ=MONTHLY;BYSETPOS=-1;BYDAY=MO,TU",
      ),
    );
    expect(odd.unsupportedRules).toBe(1);
    expect(odd.busy).toHaveLength(1);
    const many = parse(
      feed("UID:x\nDTSTART:20260302T090000Z\nDTEND:20260302T091000Z\nRRULE:FREQ=DAILY"),
      { limit: 10 },
    );
    expect(many.busy).toHaveLength(10);
    expect(many.truncated).toBe(true);
  });

  test("folded lines, quoted parameters, alarms and garbage do not break parsing", () => {
    const text = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:folded",
      'DTSTART;TZID="Europe/Madrid":2026031',
      " 0T120000",
      "DTEND;TZID=Europe/Madrid:20260310T130000",
      "BEGIN:VALARM",
      "TRIGGER:-PT10M",
      "DTSTART:19990101T000000Z",
      "END:VALARM",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "DTSTART:not-a-date",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\n");
    expect(iso(parse(text).busy)).toEqual(["2026-03-10T11:00:00.000Z/2026-03-10T12:00:00.000Z"]);
    expect(parse("<html>not a calendar</html>").busy).toEqual([]);
  });
});
