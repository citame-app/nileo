/**
 * Busy times from an iCalendar feed (RFC 5545), as published by Google Calendar's secret
 * address and iCloud's public calendars. Only what availability needs is read: start, end,
 * status, transparency, recurrence and its exceptions. Titles, places and attendees are
 * ignored so nothing private about the event reaches the salon.
 */

export interface BusyBlock {
  startsAt: Date;
  endsAt: Date;
}

export interface ParsedFeed {
  busy: BusyBlock[];
  /** Events whose recurrence uses rules Nileo does not expand; only their first time counts. */
  unsupportedRules: number;
  /** True when the feed had more busy times than the import keeps. */
  truncated: boolean;
}

export interface ParseOptions {
  /** Salon timezone, used for all-day events and times without a zone. */
  timeZone: string;
  from: Date;
  to: Date;
  /** Most busy blocks kept per feed. */
  limit?: number;
}

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

type Local =
  | { kind: "date"; date: Temporal.PlainDate }
  | { kind: "time"; time: Temporal.PlainDateTime; zone: string };

const MAX_ITERATIONS = 50_000;
const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
const SUPPORTED_RULE_PARTS = new Set([
  "FREQ",
  "INTERVAL",
  "COUNT",
  "UNTIL",
  "BYDAY",
  "BYMONTHDAY",
  "BYMONTH",
  "WKST",
]);

function unfold(text: string) {
  return text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
}

function parseLine(line: string): Prop | null {
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') quoted = !quoted;
    else if (char === ":" && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const [name = "", ...rest] = line.slice(0, colon).split(";");
  const params: Record<string, string> = {};
  for (const part of rest) {
    const eq = part.indexOf("=");
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1).trim() };
}

/** Properties of each VEVENT, ignoring nested components such as alarms. */
function events(text: string) {
  const found: Prop[][] = [];
  const stack: string[] = [];
  let current: Prop[] | null = null;
  for (const line of unfold(text)) {
    const prop = parseLine(line);
    if (!prop) continue;
    if (prop.name === "BEGIN") {
      const component = prop.value.toUpperCase();
      stack.push(component);
      if (component === "VEVENT") current = [];
    } else if (prop.name === "END") {
      const component = stack.pop();
      if (component === "VEVENT" && current) {
        found.push(current);
        current = null;
      }
    } else if (current && stack.at(-1) === "VEVENT") current.push(prop);
  }
  return found;
}

const zones = new Map<string, boolean>();
function validZone(zone: string | undefined) {
  if (!zone) return null;
  const name = zone.replace(/^\//, "");
  if (!zones.has(name)) {
    try {
      Temporal.Now.zonedDateTimeISO(name);
      zones.set(name, true);
    } catch {
      zones.set(name, false);
    }
  }
  return zones.get(name) ? name : null;
}

const DATE = /^(\d{4})(\d{2})(\d{2})$/;
const DATE_TIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;

function parseValue(value: string, params: Record<string, string>, fallbackZone: string) {
  const date = DATE.exec(value);
  if (date) {
    const [, y, m, d] = date;
    return { kind: "date", date: Temporal.PlainDate.from(`${y}-${m}-${d}`) } as Local;
  }
  const time = DATE_TIME.exec(value);
  if (!time) return null;
  const [, y, mo, d, h, mi, s, utc] = time;
  const seconds = Math.min(Number(s), 59);
  return {
    kind: "time",
    time: Temporal.PlainDateTime.from(
      `${y}-${mo}-${d}T${h}:${mi}:${String(seconds).padStart(2, "0")}`,
    ),
    zone: utc ? "UTC" : (validZone(params.TZID) ?? fallbackZone),
  } as Local;
}

function parseWhen(prop: Prop | undefined, fallbackZone: string) {
  if (!prop) return null;
  try {
    return parseValue(prop.value, prop.params, fallbackZone);
  } catch {
    return null;
  }
}

function instantOf(local: Local, salonZone: string) {
  return local.kind === "date"
    ? local.date.toZonedDateTime({ timeZone: salonZone }).toInstant()
    : local.time.toZonedDateTime(local.zone, { disambiguation: "compatible" }).toInstant();
}

const DURATION = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
function durationMs(value: string) {
  const match = DURATION.exec(value);
  if (!match || match[1] === "-") return null;
  const [, , w, d, h, m, s] = match;
  const days = Number(w ?? 0) * 7 + Number(d ?? 0);
  return {
    days,
    ms: ((Number(h ?? 0) * 60 + Number(m ?? 0)) * 60 + Number(s ?? 0)) * 1000,
  };
}

/** Key of an occurrence start, used to match EXDATE and RECURRENCE-ID. */
function occurrenceKey(local: Local, salonZone: string) {
  return local.kind === "date"
    ? `d:${local.date.toString()}`
    : `t:${instantOf(local, salonZone).epochMilliseconds}`;
}

interface Rule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  until?: Local;
  byDay: { ordinal: number; weekday: number }[];
  byMonthDay: number[];
  byMonth: number[];
  weekStart: number;
}

function parseRule(value: string, zone: string): Rule | "unsupported" {
  const parts = new Map<string, string>();
  for (const part of value.split(";")) {
    const [key, val] = part.split("=");
    if (key && val !== undefined) parts.set(key.toUpperCase(), val.toUpperCase());
  }
  const freq = parts.get("FREQ");
  if (
    !freq ||
    !["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq) ||
    [...parts.keys()].some((key) => !SUPPORTED_RULE_PARTS.has(key))
  )
    return "unsupported";
  const byDay: Rule["byDay"] = [];
  for (const item of parts.get("BYDAY")?.split(",") ?? []) {
    const match = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/.exec(item);
    if (!match) return "unsupported";
    byDay.push({
      ordinal: Number(match[1] ?? 0),
      weekday: WEEKDAYS.indexOf(match[2] as (typeof WEEKDAYS)[number]) + 1,
    });
  }
  const numbers = (key: string, min: number, max: number) => {
    const list = (parts.get(key)?.split(",") ?? []).map(Number);
    return list.every(
      (n) => Number.isInteger(n) && n !== 0 && Math.abs(n) >= min && Math.abs(n) <= max,
    )
      ? list
      : null;
  };
  const byMonthDay = numbers("BYMONTHDAY", 1, 31);
  const byMonth = numbers("BYMONTH", 1, 12);
  if (!byMonthDay || !byMonth || byMonth.some((n) => n < 0)) return "unsupported";
  const until = parts.get("UNTIL");
  const interval = Number(parts.get("INTERVAL") ?? 1);
  const count = parts.get("COUNT");
  const weekStart = WEEKDAYS.indexOf((parts.get("WKST") ?? "MO") as (typeof WEEKDAYS)[number]);
  if (!Number.isInteger(interval) || interval < 1 || weekStart < 0) return "unsupported";
  return {
    freq: freq as Rule["freq"],
    interval,
    ...(count && /^\d+$/.test(count) ? { count: Number(count) } : {}),
    ...(until ? { until: parseValue(until, {}, zone) ?? undefined } : {}),
    byDay,
    byMonthDay,
    byMonth,
    weekStart: weekStart + 1,
  };
}

/** Days of `month` matching an ordinal weekday rule such as 2TU or -1FR (0 = every one). */
function weekdaysInMonth(month: Temporal.PlainYearMonth, weekday: number, ordinal: number) {
  const days: number[] = [];
  for (let day = 1; day <= month.daysInMonth; day++)
    if (month.toPlainDate({ day }).dayOfWeek === weekday) days.push(day);
  if (ordinal === 0) return days;
  const picked = ordinal > 0 ? days[ordinal - 1] : days[days.length + ordinal];
  return picked === undefined ? [] : [picked];
}

function monthDays(month: Temporal.PlainYearMonth, rule: Rule, seedDay: number) {
  if (rule.byMonthDay.length)
    return rule.byMonthDay
      .map((n) => (n > 0 ? n : month.daysInMonth + n + 1))
      .filter((day) => day >= 1 && day <= month.daysInMonth);
  if (rule.byDay.length)
    return rule.byDay.flatMap(({ weekday, ordinal }) => weekdaysInMonth(month, weekday, ordinal));
  return seedDay <= month.daysInMonth ? [seedDay] : [];
}

/** Candidate dates of period `k` of the rule, in calendar order. */
function periodDates(seed: Temporal.PlainDate, rule: Rule, k: number): Temporal.PlainDate[] {
  const step = k * rule.interval;
  let dates: Temporal.PlainDate[];
  switch (rule.freq) {
    case "DAILY":
      dates = [seed.add({ days: step })];
      break;
    case "WEEKLY": {
      const anchor = seed.add({ weeks: step });
      const weekStart = anchor.subtract({ days: (anchor.dayOfWeek - rule.weekStart + 7) % 7 });
      dates = rule.byDay.length
        ? rule.byDay.map(({ weekday }) =>
            weekStart.add({ days: (weekday - rule.weekStart + 7) % 7 }),
          )
        : [anchor];
      break;
    }
    case "MONTHLY": {
      const month = Temporal.PlainYearMonth.from({ year: seed.year, month: seed.month }).add({
        months: step,
      });
      dates = monthDays(month, rule, seed.day).map((day) => month.toPlainDate({ day }));
      break;
    }
    case "YEARLY": {
      const year = seed.year + step;
      const months = rule.byMonth.length ? rule.byMonth : [seed.month];
      dates = months.flatMap((m) => {
        const month = Temporal.PlainYearMonth.from({ year, month: m });
        const own =
          rule.byMonthDay.length || rule.byDay.length
            ? monthDays(month, rule, seed.day)
            : seed.day <= month.daysInMonth
              ? [seed.day]
              : [];
        return own.map((day) => month.toPlainDate({ day }));
      });
      break;
    }
  }
  return dates
    .filter((date) => !rule.byMonth.length || rule.byMonth.includes(date.month))
    .filter(
      (date) =>
        rule.freq !== "DAILY" ||
        !rule.byDay.length ||
        rule.byDay.some((d) => d.weekday === date.dayOfWeek),
    )
    .filter(
      (date) =>
        rule.freq !== "DAILY" || !rule.byMonthDay.length || rule.byMonthDay.includes(date.day),
    )
    .sort(Temporal.PlainDate.compare);
}

function withDate(local: Local, date: Temporal.PlainDate): Local {
  return local.kind === "date"
    ? { kind: "date", date }
    : { kind: "time", time: date.toPlainDateTime(local.time.toPlainTime()), zone: local.zone };
}

function* expand(seed: Local, rule: Rule, endMs: number, salonZone: string) {
  const seedDate = seed.kind === "date" ? seed.date : seed.time.toPlainDate();
  const seedMs = instantOf(seed, salonZone).epochMilliseconds;
  const untilMs = rule.until ? instantOf(rule.until, salonZone).epochMilliseconds : Infinity;
  let produced = 0;
  for (let k = 0; k < MAX_ITERATIONS; k++) {
    const dates = periodDates(seedDate, rule, k);
    let past = false;
    for (const date of dates) {
      const occurrence = withDate(seed, date);
      const ms = instantOf(occurrence, salonZone).epochMilliseconds;
      if (ms < seedMs) continue;
      if (ms > untilMs || ms > endMs) {
        past = true;
        break;
      }
      yield occurrence;
      produced++;
      if (rule.count !== undefined && produced >= rule.count) return;
    }
    if (past) return;
    // Periods without candidates (the 31st of a short month) advance until the window ends.
    const unit = { DAILY: "days", WEEKLY: "weeks", MONTHLY: "months", YEARLY: "years" } as const;
    const anchor = seedDate.add({ [unit[rule.freq]]: (k + 1) * rule.interval });
    if (instantOf(withDate(seed, anchor), salonZone).epochMilliseconds > endMs + 32 * 86_400_000)
      return;
  }
}

function prop(list: Prop[], name: string) {
  return list.find((p) => p.name === name);
}

export function parseBusy(text: string, options: ParseOptions): ParsedFeed {
  const salonZone = options.timeZone;
  const fromMs = options.from.getTime();
  const toMs = options.to.getTime();
  const limit = options.limit ?? 2000;
  const busy = new Map<string, BusyBlock>();
  let unsupportedRules = 0;
  let truncated = false;

  const all = events(text);
  // Moved or cancelled single occurrences of a recurring event, per UID.
  const overridden = new Map<string, Set<string>>();
  for (const event of all) {
    const uid = prop(event, "UID")?.value ?? "";
    const recurrence = parseWhen(prop(event, "RECURRENCE-ID"), salonZone);
    if (uid && recurrence) {
      const set = overridden.get(uid) ?? new Set<string>();
      set.add(occurrenceKey(recurrence, salonZone));
      overridden.set(uid, set);
    }
  }

  const add = (startMs: number, endMs: number) => {
    if (endMs <= startMs || endMs <= fromMs || startMs >= toMs) return;
    const key = `${startMs}:${endMs}`;
    if (busy.has(key)) return;
    if (busy.size >= limit) {
      truncated = true;
      return;
    }
    busy.set(key, { startsAt: new Date(startMs), endsAt: new Date(endMs) });
  };

  for (const event of all) {
    if (prop(event, "STATUS")?.value.toUpperCase() === "CANCELLED") continue;
    if (prop(event, "TRANSP")?.value.toUpperCase() === "TRANSPARENT") continue;
    const start = parseWhen(prop(event, "DTSTART"), salonZone);
    if (!start) continue;
    const end = parseWhen(prop(event, "DTEND"), salonZone);
    const duration = prop(event, "DURATION");
    // Length of one occurrence, in days for all-day events and milliseconds otherwise.
    let lengthDays = 1;
    let lengthMs = 0;
    if (start.kind === "date") {
      if (end?.kind === "date") lengthDays = Math.max(1, start.date.until(end.date).days);
      else if (duration) lengthDays = Math.max(1, durationMs(duration.value)?.days ?? 1);
    } else if (end && end.kind === "time") {
      lengthMs =
        instantOf(end, salonZone).epochMilliseconds - instantOf(start, salonZone).epochMilliseconds;
    } else if (duration) {
      const parsed = durationMs(duration.value);
      lengthMs = parsed ? parsed.days * 86_400_000 + parsed.ms : 0;
    }
    const block = (occurrence: Local) => {
      if (occurrence.kind === "date") {
        const startMs = instantOf(occurrence, salonZone).epochMilliseconds;
        const endMs = instantOf(
          { kind: "date", date: occurrence.date.add({ days: lengthDays }) },
          salonZone,
        ).epochMilliseconds;
        add(startMs, endMs);
      } else {
        const startMs = instantOf(occurrence, salonZone).epochMilliseconds;
        add(startMs, startMs + lengthMs);
      }
    };

    const uid = prop(event, "UID")?.value ?? "";
    const isOverride = Boolean(prop(event, "RECURRENCE-ID"));
    const ruleProp = prop(event, "RRULE");
    if (!ruleProp || isOverride) {
      block(start);
      continue;
    }
    const zone = start.kind === "time" ? start.zone : salonZone;
    const rule = parseRule(ruleProp.value, zone);
    if (rule === "unsupported") {
      unsupportedRules++;
      block(start);
      continue;
    }
    const excluded = new Set(overridden.get(uid) ?? []);
    for (const ex of event.filter((p) => p.name === "EXDATE"))
      for (const value of ex.value.split(",")) {
        const parsed = (() => {
          try {
            return parseValue(value.trim(), ex.params, zone);
          } catch {
            return null;
          }
        })();
        if (parsed) excluded.add(occurrenceKey(parsed, salonZone));
      }
    const lastStart = toMs;
    for (const occurrence of expand(start, rule, lastStart, salonZone)) {
      if (excluded.has(occurrenceKey(occurrence, salonZone))) continue;
      block(occurrence);
      if (truncated) break;
    }
  }
  const sorted = [...busy.values()].sort(
    (a, b) =>
      a.startsAt.getTime() - b.startsAt.getTime() || a.endsAt.getTime() - b.endsAt.getTime(),
  );
  return { busy: sorted, unsupportedRules, truncated };
}
