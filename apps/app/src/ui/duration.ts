import { t } from "nsh/i18n";

/** "45 min", "1 h", "1 h 30 min". */
export function formatDuration(minutes: number): string {
  if (minutes < 60) return t("catalog.duration.minutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest
    ? t("catalog.duration.hoursMinutes", { hours, minutes: rest })
    : t("catalog.duration.hours", { hours });
}
