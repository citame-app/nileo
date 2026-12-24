import type { PromotionTiming } from "@sob/contracts";
import { createTranslator, type Locale } from "~/i18n";
import { formatMoney, formatNumber } from "~/lib/format";
export function promotionWeekday(day: number, locale: Locale) {
  return new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
    new Date(Date.UTC(2026, 2, 2 + day - 1)),
  );
}
const clock = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
export function promotionTimingConditions(
  timing: PromotionTiming,
  timeZone: string,
  locale: Locale,
  kind: "percent" | "fixed" = "percent",
): string[] {
  const t = createTranslator(locale);
  const list = (weekdays: number[]) =>
    new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(
      [...weekdays].sort((a, b) => a - b).map((day) => promotionWeekday(day, locale)),
    );
  const windows = timing.windows ?? [timing];
  return [
    ...windows.map((window) => {
      const text = t("timedPromotions.conditions", {
        days: list(window.weekdays),
        from: clock(window.startMinute),
        before: clock(window.endMinute),
        zone: timeZone,
      });
      if (!("value" in window) || timing.windows === undefined || timing.windows.length < 2)
        return text;
      // Happy Hours: each window names its own discount (percent or fixed, as the offer).
      return `${text} (${kind === "fixed" ? formatMoney(window.value, "EUR", locale) : `${formatNumber(window.value / 100, locale)} %`})`;
    }),
    ...(timing.lastMinuteHours === null
      ? []
      : [t("timedPromotions.lead", { hours: timing.lastMinuteHours })]),
    t("timedPromotions.move"),
  ];
}
