/**
 * Dates in the salon's time zone, whatever the device's. A day is a calendar date
 * (`YYYY-MM-DD`) of the salon; instants are ISO strings as the API sends them.
 */

/** The offset of `timeZone` from UTC at `instant`, in minutes. */
function offsetMinutes(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return Math.round((asUtc - instant.getTime()) / 60_000);
}

/** The instant the salon's day `date` starts at. */
export function startOfDay(date: string, timeZone: string): Date {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const guess = new Date(Date.UTC(year, month - 1, day));
  // Twice: the offset at midnight may differ from the one at the UTC guess (a DST change).
  const first = new Date(guess.getTime() - offsetMinutes(guess, timeZone) * 60_000);
  return new Date(guess.getTime() - offsetMinutes(first, timeZone) * 60_000);
}

/** The salon's date at `instant`. */
export function dateIn(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** `date` moved by `days` calendar days. */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** The range of the salon's day `date`, as the calendar endpoint takes it. */
export function dayRange(date: string, timeZone: string): { from: string; to: string } {
  return {
    from: startOfDay(date, timeZone).toISOString(),
    to: startOfDay(addDays(date, 1), timeZone).toISOString(),
  };
}

export function formatTime(instant: string, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, { timeZone, hour: "2-digit", minute: "2-digit" }).format(
    new Date(instant),
  );
}

/** "lunes, 14 de diciembre" */
export function formatDay(date: string, locale: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/** "lun, 14 dic, 10:30" */
export function formatDateTime(instant: string, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(instant));
}

export function formatMoney(cents: number, currency: string, locale: string): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(cents / 100);
}

/** Minutes between two instants. */
export function minutesBetween(from: string, to: string): number {
  return Math.round((new Date(to).getTime() - new Date(from).getTime()) / 60_000);
}

/** The first letters of up to two words of `name`, for an avatar. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() ?? "")
    .join("");
}

/** "miércoles, 9 de diciembre" → "Miércoles, 9 de diciembre". */
export const sentenceCase = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/** The Monday of the week (Monday to Sunday) that holds the calendar date `date`. */
export function startOfWeek(date: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0 Sunday … 6 Saturday
  return addDays(date, -((weekday + 6) % 7));
}

/** The seven dates, Monday first, of the week that holds `date`. */
export function weekDays(date: string): string[] {
  const monday = startOfWeek(date);
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

/** The range of the salon's week that holds `date`, Monday to the next Monday, as the calendar endpoint takes it. */
export function weekRange(date: string, timeZone: string): { from: string; to: string } {
  const monday = startOfWeek(date);
  return {
    from: startOfDay(monday, timeZone).toISOString(),
    to: startOfDay(addDays(monday, 7), timeZone).toISOString(),
  };
}

/** The weekday of `date` in one letter: "L", "M", "X"… in Spanish. */
export function formatWeekdayInitial(date: string, locale: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const instant = new Date(Date.UTC(year, month - 1, day));
  // Spanish calendars write Wednesday "X" so it is not taken for Tuesday's "M"; Intl says "M".
  if (/^es\b/i.test(locale) && instant.getUTCDay() === 3) return "X";
  return new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday: "narrow" })
    .format(instant)
    .toLocaleUpperCase();
}

/** The week that holds `date`, Monday to Sunday: "7 dic – 13 dic". */
export function formatWeek(date: string, locale: string): string {
  const days = weekDays(date);
  const format = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
  });
  const at = (d: string) => {
    const [year, month, day] = d.split("-").map(Number) as [number, number, number];
    return format.format(new Date(Date.UTC(year, month - 1, day)));
  };
  return `${at(days[0] as string)} – ${at(days[6] as string)}`;
}
