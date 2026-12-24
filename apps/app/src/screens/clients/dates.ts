/** "3 dic 2026": a day of the salon, short, for lists and the client's history. */
export function formatShortDate(instant: string, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(instant));
}
