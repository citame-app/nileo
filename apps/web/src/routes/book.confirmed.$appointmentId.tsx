import type { Appointment } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { useStore } from "@tanstack/react-store";
import { PageContainer } from "~/components/pages";
import { Button, buttonClasses } from "~/components/ui/button";
import {
  CalendarIcon,
  CheckIcon,
  ClockIcon,
  DownloadIcon,
  HomeIcon,
  UserIcon,
} from "~/components/ui/icons";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { HomeVisitLine } from "~/features/booking/home-visit";
import { buildIcs, icsFileName } from "~/features/booking/ics";
import { BookingProtectionNotice } from "~/features/booking/protection";
import { appointmentClientEnd } from "~/features/booking/review-card";
import { priceLabel, totalPriceLabel } from "~/features/booking/service-price";
import { bookingStore } from "~/features/booking/store";
import { AttendeeLine } from "~/features/family/family";
import { createTranslator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateLong, formatMoney, formatTime, localDateOf } from "~/lib/format";
import { myAppointmentsQuery, staffQuery } from "~/lib/queries";
import { pageMeta } from "~/lib/seo";

export const Route = createFileRoute("/book/confirmed/$appointmentId")({
  beforeLoad: ({ context }) => {
    if (!context.session) throw redirect({ to: "/sign-in", search: { redirect: "/account" } });
  },
  head: ({ match }) => {
    const { locale, salon } = match.context;
    const t = createTranslator(locale);
    return {
      meta: pageMeta({
        title: t("booking.confirmed.title"),
        description: t("booking.confirmed.lead"),
        siteName: salon.name,
        locale,
        noindex: true,
      }),
    };
  },
  component: Confirmed,
});

function Confirmed() {
  const { appointmentId } = Route.useParams();
  const { salon } = Route.useRouteContext();
  const justBooked = useStore(bookingStore, (state) => state.lastBooked);
  const known = justBooked?.id === appointmentId ? justBooked : undefined;
  const mine = useQuery({ ...myAppointmentsQuery, refetchInterval: 3000 });
  const staff = useQuery(staffQuery);
  const appointment = mine.data?.find((item) => item.id === appointmentId) ?? known;

  if (!appointment && mine.isPending) {
    return (
      <PageContainer width="max-w-xl">
        <div className="space-y-4 py-12" aria-busy="true">
          <Skeleton className="mx-auto size-16 rounded-full" />
          <Skeleton className="h-8 w-2/3" />
          <Skeleton className="h-40 w-full" />
        </div>
      </PageContainer>
    );
  }
  if (!appointment) {
    return (
      <PageContainer width="max-w-xl">
        <div className="py-12">
          <ErrorState error={mine.error ?? new Error("not found")} onRetry={() => mine.refetch()} />
        </div>
      </PageContainer>
    );
  }
  const staffName =
    staff.data?.find((member) => member.id === appointment.staffId)?.displayName ?? "";
  return (
    <ConfirmedView
      appointment={appointment}
      staffName={staffName}
      salonName={salon.name}
      timeZone={salon.timezone}
    />
  );
}

function ConfirmedView({
  appointment,
  staffName,
  salonName,
  timeZone,
}: {
  appointment: Appointment;
  staffName: string;
  salonName: string;
  timeZone: string;
}) {
  const { t, locale } = useI18n();
  const localDate = localDateOf(appointment.startsAt, timeZone);
  const total =
    appointment.bookingPrice?.totalCents ??
    appointment.services.reduce((sum, s) => sum + s.priceCents, 0);
  const currency = appointment.services[0]?.currency ?? "EUR";
  const pendingDeposit = appointment.protection?.state === "pending";
  const closed = appointment.status === "cancelled";
  const awaitingSalon = !closed && appointment.approvalState === "pending";
  const clientEnd = appointmentClientEnd(appointment);
  const profile = useQuery({
    queryKey: ["public-business-profile"],
    queryFn: () => api().businessProfile(),
    staleTime: 5 * 60_000,
  });
  const address = profile.data?.profile?.address ?? null;

  function downloadIcs() {
    const names = appointment.services.map((s) => s.name).join(", ");
    const ics = buildIcs({
      uid: appointment.id,
      startsAt: appointment.startsAt,
      endsAt: clientEnd,
      summary: t("booking.ics.summary", { salon: salonName, services: names }),
      description: [names, staffName && t("booking.ics.with", { name: staffName })]
        .filter(Boolean)
        .join("\n"),
      location: address ? `${salonName}, ${address}` : salonName,
    });
    const url = URL.createObjectURL(new Blob([ics], { type: "text/calendar;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = icsFileName(localDate);
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <PageContainer width="max-w-xl">
      <div className="py-10 sm:py-16">
        <div className="sob-rise text-center">
          <span className="mx-auto grid size-16 place-items-center rounded-full bg-success-soft text-success-fg">
            {pendingDeposit || closed || awaitingSalon ? (
              <ClockIcon width={32} height={32} />
            ) : (
              <CheckIcon width={32} height={32} strokeWidth={2.25} />
            )}
          </span>
          <h1 className="mt-5 text-title" tabIndex={-1}>
            {t(
              pendingDeposit
                ? "protection.pendingTitle"
                : closed
                  ? "protection.state.cancelled"
                  : awaitingSalon
                    ? "bookingControls.client.pendingBadge"
                    : "booking.confirmed.title",
            )}
          </h1>
          <p className="mt-2 text-muted" role="status">
            {t(
              pendingDeposit
                ? "protection.pendingLead"
                : closed && appointment.protection
                  ? `protection.state.${appointment.protection.state}`
                  : awaitingSalon
                    ? "bookingControls.client.pending"
                    : "booking.confirmed.lead",
            )}
          </p>
        </div>

        <div className="mt-8 rounded-xl border border-line bg-surface p-6 shadow-md">
          <dl className="space-y-3">
            <div className="flex items-start gap-3">
              <dt className="mt-0.5 text-muted">
                <CalendarIcon />
                <span className="sr-only">{t("bookingUx.review.date")}</span>
              </dt>
              <dd className="font-medium">{formatDateLong(localDate, locale)}</dd>
            </div>
            <div className="flex items-start gap-3">
              <dt className="mt-0.5 text-muted">
                <ClockIcon />
                <span className="sr-only">{t("bookingUx.review.time")}</span>
              </dt>
              <dd className="tabular-nums">
                {formatTime(appointment.startsAt, timeZone, locale)} –{" "}
                {formatTime(clientEnd, timeZone, locale)}
              </dd>
            </div>
            {address && !appointment.homeVisit && (
              <div className="flex items-start gap-3">
                <dt className="mt-0.5 text-muted">
                  <HomeIcon />
                  <span className="sr-only">{t("booking.review.where")}</span>
                </dt>
                <dd className="min-w-0 wrap-anywhere">
                  <address className="not-italic">{address}</address>
                  <a
                    href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-11 items-center text-sm font-medium text-accent-text underline underline-offset-4"
                  >
                    {t("bookingUx.confirmed.directions")}
                  </a>
                </dd>
              </div>
            )}
            {staffName && (
              <div className="flex items-start gap-3">
                <dt className="mt-0.5 text-muted">
                  <UserIcon />
                  <span className="sr-only">{t("booking.summary.professional")}</span>
                </dt>
                <dd>{staffName}</dd>
              </div>
            )}
          </dl>
          <AttendeeLine attendee={appointment.attendee} className="mt-4 font-medium" />
          <HomeVisitLine visit={appointment.homeVisit} className="mt-2 font-medium" />
          <ul className="mt-5 divide-y divide-line border-t border-line">
            {appointment.services.map((service, index) => (
              <li
                // a static list; a service can repeat
                key={`${service.name}-${index}`}
                className="flex justify-between gap-3 py-2.5"
              >
                <span>{service.name}</span>
                <span className="text-muted">{priceLabel(t, locale, service, true)}</span>
              </li>
            ))}
          </ul>
          {appointment.bookingPrice && appointment.bookingPrice.discountCents > 0 && (
            <p className="flex justify-between border-t border-line py-3">
              <span>{t("bookingPromotion.discount")}</span>
              <span>
                −
                {formatMoney(
                  appointment.bookingPrice.discountCents,
                  appointment.bookingPrice.currency,
                  locale,
                )}
              </span>
            </p>
          )}
          <p className="flex justify-between border-t border-line pt-3 font-display text-xl font-semibold">
            <span>{t("booking.review.total")}</span>
            <span>
              {appointment.bookingPrice?.finalized
                ? formatMoney(total, currency, locale)
                : totalPriceLabel(t, locale, appointment.services, total, currency, true)}
            </span>
          </p>
        </div>

        {appointment.protection && (
          <div className="mt-6">
            <BookingProtectionNotice protection={appointment.protection} />
          </div>
        )}
        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <Button
            variant="secondary"
            size="lg"
            onClick={downloadIcs}
            disabled={pendingDeposit || closed}
          >
            <DownloadIcon />
            {t("booking.confirmed.calendar")}
          </Button>
          <Link
            to="/account"
            search={{ highlight: appointment.id }}
            className={buttonClasses({ size: "lg" })}
          >
            {t("booking.confirmed.manage")}
          </Link>
        </div>
        <p className="mt-6 text-center">
          <Link to="/book" className="font-medium text-accent-text underline underline-offset-4">
            {t("booking.confirmed.another")}
          </Link>
        </p>
      </div>
    </PageContainer>
  );
}
