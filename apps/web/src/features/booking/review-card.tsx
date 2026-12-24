import type { Service } from "@sob/contracts";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useI18n } from "~/i18n/react";
import { formatDateLong, formatDuration, formatTime, localDateOf } from "~/lib/format";
import { type BookingSearch, type BookingStep, serializeBookingSearch } from "./search";
import { STEP_PATH } from "./use-booking";

/** Client-facing end of a visit: the services' own durations, never the salon's internal margin. */
export function clientEndsAt(startsAt: string, durationMinutes: number): string {
  return new Date(Date.parse(startsAt) + durationMinutes * 60_000).toISOString();
}

/**
 * End time shown to clients for a booked appointment: the stored end minus the cleanup margin
 * after the last service, which is the salon's time, not the client's.
 */
export function appointmentClientEnd(appointment: {
  startsAt: string;
  endsAt: string;
  services: { bufferMinutes: number }[];
}): string {
  const margin = appointment.services.at(-1)?.bufferMinutes ?? 0;
  const end = Date.parse(appointment.endsAt) - margin * 60_000;
  return new Date(Math.max(end, Date.parse(appointment.startsAt))).toISOString();
}

/**
 * Everything being booked, at the top of "Revisa y confirma", with a "Cambiar" link per row: on
 * phones the running summary is a collapsed bottom bar, so the choices would otherwise be hidden.
 */
export function ReviewCard({
  services,
  search,
  staffName,
  timeZone,
  total,
  durationMinutes,
}: {
  services: Service[];
  search: BookingSearch;
  staffName: string | undefined;
  timeZone: string;
  total: string | null;
  durationMinutes: number;
}) {
  const { t, locale } = useI18n();
  const change = (step: BookingStep, label: string) => (
    <Link
      to={STEP_PATH[step]}
      search={serializeBookingSearch(search)}
      className="inline-flex min-h-11 shrink-0 items-center text-sm font-medium text-accent-text underline underline-offset-4"
      aria-label={`${t("bookingUx.review.change")}: ${label}`}
    >
      {t("bookingUx.review.change")}
    </Link>
  );
  const row = (label: string, value: ReactNode, action?: ReactNode) => (
    // A <dl> group may only hold <dt>/<dd>: the "Cambiar" link sits in its own <dd> beside them.
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 py-2.5">
      <dt className="col-start-1 text-sm text-muted">{label}</dt>
      <dd className="col-start-1 font-medium wrap-anywhere">{value}</dd>
      {action && <dd className="col-start-2 row-span-2 row-start-1">{action}</dd>}
    </div>
  );
  return (
    <section
      aria-labelledby="review-card-title"
      className="rounded-xl border border-line bg-surface p-5 shadow-sm"
    >
      <h2 id="review-card-title" className="text-heading">
        {t("booking.summary.title")}
      </h2>
      <dl className="mt-2 divide-y divide-line">
        {row(
          t("booking.step.services"),
          <>
            {services.map((service) => service.name).join(" + ")}
            <span className="block text-sm font-normal text-muted">
              {formatDuration(durationMinutes, locale)}
            </span>
          </>,
          change("services", t("booking.step.services")),
        )}
        {search.slot &&
          row(
            t("bookingUx.review.date"),
            formatDateLong(localDateOf(search.slot, timeZone), locale),
            change("time", t("bookingUx.review.date")),
          )}
        {search.slot &&
          row(
            t("bookingUx.review.time"),
            <span className="tabular-nums">
              {formatTime(search.slot, timeZone, locale)} –{" "}
              {formatTime(clientEndsAt(search.slot, durationMinutes), timeZone, locale)}
            </span>,
          )}
        {staffName &&
          row(
            t("booking.summary.professional"),
            staffName,
            change("time", t("booking.summary.professional")),
          )}
        {total && row(t("booking.review.total"), total)}
      </dl>
    </section>
  );
}
