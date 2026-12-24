/** What the messages list and a conversation share: when things were said, and a nudge to reload. */
import { signal } from "nsh";
import { t } from "nsh/i18n";
import { addDays, dateIn, formatDay, formatTime, sentenceCase } from "../../format";

/** Bumped when a conversation was read or answered, so the list of threads loads again. */
export const threadsChanged = signal(0);

/** "Hoy", "Ayer" or "Lunes, 14 de diciembre": the salon's day `date` above its messages. */
export function dayLabel(date: string, now: Date, locale: string, timeZone: string): string {
  const today = dateIn(now, timeZone);
  if (date === today) return t("messages.today");
  if (date === addDays(today, -1)) return t("messages.yesterday");
  return sentenceCase(formatDay(date, locale));
}

/** When a thread last moved: "10:30" today, "Ayer", "lun" this week, "14 dic" before. */
export function shortWhen(instant: string, now: Date, locale: string, timeZone: string): string {
  const date = dateIn(new Date(instant), timeZone);
  const today = dateIn(now, timeZone);
  if (date === today) return formatTime(instant, locale, timeZone);
  if (date === addDays(today, -1)) return t("messages.yesterday");
  const options: Intl.DateTimeFormatOptions =
    date > addDays(today, -7)
      ? { timeZone, weekday: "short" }
      : { timeZone, day: "numeric", month: "short" };
  return new Intl.DateTimeFormat(locale, options).format(new Date(instant));
}
