import type { DateShiftRange, Service } from "@sob/contracts";
import { Link } from "@tanstack/react-router";
import { ClockIcon, HomeIcon, SparkleIcon } from "~/components/ui/icons";
import { useI18n } from "~/i18n/react";
import { formatWallTime } from "~/lib/format";

/**
 * The first-screen facts a client looks for before booking (like a listing card): rating and
 * number of reviews, address with directions, and today's opening hours.
 */
export function SalonFacts({
  address,
  reviews,
  today,
  hasSchedule,
}: {
  address: string | null;
  reviews: { total: number; average: number | null } | null;
  today: DateShiftRange[] | undefined;
  hasSchedule: boolean;
}) {
  const { t, locale } = useI18n();
  const rated = reviews && reviews.total > 0 && reviews.average !== null;
  if (!rated && !address && !hasSchedule) return null;
  const hours = today?.length
    ? today
        .map(
          ({ startTime, endTime }) =>
            `${formatWallTime(startTime, locale)}–${formatWallTime(endTime, locale)}`,
        )
        .join(", ")
    : t("settings.opening.closed");
  return (
    <ul className="salon-facts" aria-label={t("bookingUx.home.facts")}>
      {rated && (
        <li className="flex items-center gap-2">
          <SparkleIcon width={16} height={16} aria-hidden="true" />
          <Link to="/reviews">
            {t("bookingUx.home.rating", {
              rating: new Intl.NumberFormat(locale, {
                minimumFractionDigits: 1,
                maximumFractionDigits: 1,
              }).format(reviews.average ?? 0),
              count: reviews.total,
            })}
          </Link>
        </li>
      )}
      {address && (
        <li className="flex items-start gap-2">
          <HomeIcon width={16} height={16} aria-hidden="true" className="mt-0.5 shrink-0" />
          <a
            href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="min-w-0 wrap-anywhere"
          >
            {address}
          </a>
        </li>
      )}
      {hasSchedule && (
        <li className="flex items-center gap-2">
          <ClockIcon width={16} height={16} aria-hidden="true" />
          <span>
            {t("settings.opening.today")} · {hours}
          </span>
        </li>
      )}
    </ul>
  );
}

/**
 * Services grouped by their category, in catalogue order; uncategorised ones go last under
 * `otherLabel` (or without a heading when nothing is categorised). Add-ons are left out.
 */
export function serviceGroups(
  services: Service[],
  otherLabel: string,
  locale: string,
): { name: string; services: Service[] }[] {
  const bookable = services.filter((service) => service.catalog?.kind !== "addon");
  const categories = [
    ...new Set(bookable.map((service) => service.category).filter((c): c is string => !!c)),
  ].sort((a, b) => a.localeCompare(b, locale));
  if (categories.length === 0) return [{ name: "", services: bookable }];
  const groups = categories.map((name) => ({
    name,
    services: bookable.filter((service) => service.category === name),
  }));
  const rest = bookable.filter((service) => !service.category);
  return rest.length ? [...groups, { name: otherLabel, services: rest }] : groups;
}
