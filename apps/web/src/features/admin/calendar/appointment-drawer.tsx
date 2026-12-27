import type { CalendarAppointment, Slot, UserRole } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useId, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ChevronDownIcon } from "~/components/ui/icons";
import { TextAreaField } from "~/components/ui/select-field";
import { Sheet, SheetFooter } from "~/components/ui/sheet";
import { Skeleton } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { HomeVisitLine } from "~/features/booking/home-visit";
import { buildDateStrip } from "~/features/booking/logic";
import { BookingProtectionNotice } from "~/features/booking/protection";
import { SeriesVisits } from "~/features/booking/series-visits";
import { priceLabel, totalPriceLabel } from "~/features/booking/service-price";
import { SlotPicker } from "~/features/booking/slot-picker";
import { AttendeeLine } from "~/features/family/family";
import { useI18n } from "~/i18n/react";
import { calendarEntryQueryKey, clientDetailQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { formatDateLong, formatDuration, formatMoney, formatTime, localDateOf } from "~/lib/format";
import { processingRanges } from "~/lib/processing";
import { salonQuery } from "~/lib/queries";
import { CareAlert } from "../clients/care/care-alert";
import { AppointmentCheckout } from "../commerce/appointment-checkout";
import { BillingReviewReasons } from "../commerce/billing-review-reasons";
import { AppointmentCancellationFee } from "../commerce/cancellation-fees";
import { ImportedPriceReview } from "../commerce/imported-price-review";
import { ImportedSettlementForm } from "../commerce/imported-settlement";
import { VisitCheckout } from "../commerce/visit-checkout";
import { describeProblem, type Problem } from "../problems";
import { AppointmentActions } from "./appointment-actions";
import { AppointmentContext } from "./appointment-context";
import {
  type CalendarNoteChange,
  calendarWriteKey,
  persistCalendarMove,
  startCalendarWrite,
  usePendingCalendarWrites,
} from "./appointment-writes";
import { AppointmentBookingControls } from "./booking-controls";
import { invalidateCalendarData, mergeAppointment, mergeCalendarAppointment } from "./cache";
import { cancellationReasonKey } from "./filters";
import { availableActions } from "./logic";
import { StatusBadge } from "./status-badge";

const PAGE = 10;

export function AppointmentDrawer({
  appointment,
  staffName,
  onClose,
  role,
  billingRole = role,
  paymentActorId,
  ownStaffId,
  now,
  onReload,
  onRebook,
  readOnly = false,
}: {
  appointment: CalendarAppointment | null;
  staffName: string;
  onClose: () => void;
  role: UserRole;
  billingRole?: UserRole;
  paymentActorId?: string;
  ownStaffId: string | null;
  now: Date;
  /** Refetch the calendar so the drawer shows the latest version after a conflict. */
  onReload?: () => void;
  /** "Book again": open a new appointment with the same client, services and professional. */
  onRebook?: (appointment: CalendarAppointment) => void;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  return (
    <Sheet
      open={appointment !== null}
      onOpenChange={(open) => !open && onClose()}
      title={appointment?.clientName ?? t("drawer.title")}
      size="lg"
      // The rest of the day stays readable while an appointment is open.
      dimBackground={false}
    >
      {appointment && (
        <DrawerBody
          key={`${appointment.id}`}
          appointment={appointment}
          staffName={staffName}
          role={role}
          billingRole={billingRole}
          paymentActorId={paymentActorId}
          ownStaffId={ownStaffId}
          now={now}
          onClose={onClose}
          onReload={onReload}
          onRebook={onRebook}
          readOnly={readOnly || Boolean(appointment.sourceCopy)}
        />
      )}
    </Sheet>
  );
}

function DrawerBody({
  appointment,
  staffName,
  role,
  billingRole,
  paymentActorId,
  ownStaffId,
  now,
  onClose,
  onReload,
  onRebook,
  readOnly = false,
}: {
  appointment: CalendarAppointment;
  staffName: string;
  role: UserRole;
  billingRole: UserRole;
  paymentActorId?: string;
  ownStaffId: string | null;
  now: Date;
  onClose: () => void;
  onReload?: () => void;
  onRebook?: (appointment: CalendarAppointment) => void;
  readOnly?: boolean;
}) {
  const { t, locale, timeZone } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const client = useQuery({ ...clientDetailQuery(appointment.clientId), enabled: !readOnly });
  const salon = useQuery(salonQuery);
  const savedNotes = appointment.notes ?? "";
  const [notesDraft, setNotesDraft] = useState<{
    notes: string;
    original: string;
  } | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [moving, setMoving] = useState(false);
  const moveHeadingId = useId();
  const [days, setDays] = useState(PAGE);
  const [date, setDate] = useState<string | undefined>();
  const [slot, setSlot] = useState<Slot | undefined>();
  const [override, setOverride] = useState(false);
  const actions = availableActions(role, appointment, now, ownStaffId, !readOnly);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreId = useId();
  const revealOnMount = useCallback(
    (node: HTMLElement | null) => node?.scrollIntoView?.({ block: "nearest" }),
    [],
  );
  const totalCents = appointment.services.reduce((sum, s) => sum + s.priceCents, 0);
  const currency = appointment.services[0]?.currency ?? "EUR";
  const minutes = Math.round(
    (Date.parse(appointment.endsAt) - Date.parse(appointment.startsAt)) / 60_000,
  );

  const afterSave = (saved: Parameters<typeof mergeAppointment>[1]) => {
    queryClient.setQueriesData<import("@sob/contracts").CalendarResponse>(
      { queryKey: ["admin", "calendar"] },
      (data) => (data ? mergeAppointment(data, saved) : data),
    );
    queryClient.setQueriesData<CalendarAppointment>(
      { queryKey: calendarEntryQueryKey(saved.id) },
      (current) => current && mergeCalendarAppointment(current, saved),
    );
    void invalidateCalendarData(queryClient);
  };

  const writePending = usePendingCalendarWrites().has(appointment.id);
  const saveNotes = useMutation({
    mutationKey: calendarWriteKey,
    mutationFn: ({ appointment, notes }: CalendarNoteChange) =>
      api().appointments.update(appointment.id, { version: appointment.version, notes }),
    onSuccess: (saved) => {
      setNotesDraft(null);
      toast.success(t("calendar.toast.notesSaved"));
      afterSave(saved);
    },
  });
  const noteChanged = notesDraft !== null && notesDraft.notes !== savedNotes;
  const notesNeedReview = noteChanged && notesDraft.original !== savedNotes;
  const noteProblem = saveNotes.isError ? describeProblem(saveNotes.error) : null;
  const noteNeedsRefresh =
    saveNotes.isError &&
    noteProblem?.recovery === "reload" &&
    appointment.version <= saveNotes.variables.appointment.version;
  const visibleProblem =
    (noteProblem?.recovery === "reload" && !noteNeedsRefresh ? null : noteProblem) ?? problem;
  const canSaveNotes =
    !readOnly && !writePending && noteChanged && !notesNeedReview && !noteNeedsRefresh;

  const move = useMutation({
    mutationKey: calendarWriteKey,
    mutationFn: persistCalendarMove,
    onSuccess: (saved) => {
      setProblem(null);
      toast.success(t("calendar.toast.rescheduled"));
      afterSave(saved);
      void queryClient.invalidateQueries({ queryKey: ["availability"] });
      onClose();
    },
    onError: (error) => {
      const next = describeProblem(error);
      setProblem(next);
      if (next.recovery === "pickAnotherTime") {
        setSlot(undefined);
        void queryClient.invalidateQueries({ queryKey: ["availability"] });
      }
    },
  });

  const serviceIds = appointment.services
    .map((s) => s.serviceId)
    .filter((id): id is string => id !== null);
  const reschedulable = serviceIds.length > 0 && serviceIds.length === appointment.services.length;
  const tz = salon.data?.timezone ?? timeZone;
  const canCharge =
    !readOnly &&
    appointment.status !== "cancelled" &&
    !appointment.externallySettled &&
    !appointment.billingReviewReasons &&
    appointment.services.length > 0 &&
    appointment.services.every((service) => service.currency === "EUR" && !service.sourceUnpriced);
  const hasStatusActions =
    actions.complete ||
    actions.noShow ||
    actions.cancel ||
    actions.completeBlockedReason !== undefined;
  const hasFooter =
    canCharge || (onRebook && !readOnly) || (actions.reschedule && !moving) || hasStatusActions;
  const dates = buildDateStrip(
    localDateOf(now.toISOString(), tz),
    days,
    salon.data?.maxDaysAhead ?? 60,
  );

  return (
    <div className="space-y-6">
      {appointment.series && (
        <SeriesVisits series={appointment.series} admin onNavigate={onClose} />
      )}
      {appointment.protection && (
        <BookingProtectionNotice protection={appointment.protection} mode="admin" role={role} />
      )}
      <AttendeeLine
        attendee={appointment.attendee}
        clientName={appointment.clientName}
        className="font-medium"
      />
      <CareAlert clientId={appointment.clientId} enabled={!readOnly} />
      <HomeVisitLine visit={appointment.homeVisit} showTravel className="font-medium" />
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={appointment.status} />
      </div>
      <AppointmentBookingControls
        appointment={appointment}
        readOnly={readOnly}
        onDecided={onClose}
      />
      {(appointment.cancellation || appointment.clientMessage) && (
        <section className="space-y-1 rounded-lg border border-line p-3 text-sm">
          {appointment.cancellation && (
            <h3 className="font-medium">{t("calendar.cancellation.title")}</h3>
          )}
          {appointment.cancellation?.reason && (
            <p>
              {t("calendar.cancellation.reason", {
                reason: t(cancellationReasonKey(appointment.cancellation.reason)),
              })}
            </p>
          )}
          {appointment.cancellation?.note && (
            <p className="whitespace-pre-wrap">
              {t("calendar.cancellation.note", { note: appointment.cancellation.note })}
            </p>
          )}
          {appointment.clientMessage && (
            <p className="whitespace-pre-wrap text-muted">
              {t("calendar.clientMessage.sent", { message: appointment.clientMessage })}
            </p>
          )}
        </section>
      )}

      {visibleProblem && (
        <div
          role="alert"
          className="rounded-lg border border-danger-fg/40 bg-danger-soft p-4 text-danger-fg"
        >
          {visibleProblem.recovery === "reload" ? (
            <>
              <p className="font-medium">{t("drawer.conflict.title")}</p>
              <p className="mt-1 text-sm">{t(visibleProblem.messageKey)}</p>
              <Button
                variant="secondary"
                className="mt-3"
                onClick={() => {
                  if (!noteNeedsRefresh) setProblem(null);
                  onReload?.();
                  void queryClient.invalidateQueries({ queryKey: ["admin"] });
                }}
              >
                {t("problem.reload")}
              </Button>
            </>
          ) : (
            <p className="font-medium">{t(visibleProblem.messageKey)}</p>
          )}
        </div>
      )}

      <dl className="grid grid-cols-[7.5rem_1fr] gap-x-4 gap-y-3 text-[0.95rem]">
        <dt className="text-muted">{t("drawer.when")}</dt>
        <dd>
          {formatDateLong(localDateOf(appointment.startsAt, timeZone), locale)},{" "}
          <span className="whitespace-nowrap">
            {formatTime(appointment.startsAt, timeZone, locale)} –{" "}
            {formatTime(appointment.endsAt, timeZone, locale)}
          </span>
          <span className="block text-sm text-muted">{formatDuration(minutes, locale)}</span>
        </dd>
        <dt className="text-muted">{t("drawer.staff")}</dt>
        <dd>{staffName}</dd>
        <dt className="text-muted">{t("drawer.services")}</dt>
        <dd>
          <ul className="space-y-0.5">
            {appointment.services.map((s) => (
              <li key={`${s.serviceId}-${s.name}`} className="flex justify-between gap-3">
                <span>{s.name}</span>
                <span className="tabular-nums text-muted">
                  {s.priceDisplayLabel ??
                    (s.sourceUnpriced ? t("badge.unquoted") : priceLabel(t, locale, s, true))}
                </span>
              </li>
            ))}
          </ul>
          {processingRanges(appointment).map((range) => (
            <p key={range.startsAt} className="mt-2 text-sm text-muted">
              {t("timing.processingRange", {
                from: formatTime(range.startsAt, timeZone, locale),
                to: formatTime(range.endsAt, timeZone, locale),
              })}
            </p>
          ))}
          <p className="mt-1 flex justify-between gap-3 border-t border-line pt-1 font-medium">
            <span>{t("drawer.total")}</span>
            <span className="tabular-nums">
              {appointment.services.some((s) => s.sourceUnpriced)
                ? t("badge.unquoted")
                : appointment.bookingPrice?.finalized
                  ? formatMoney(appointment.bookingPrice.totalCents, currency, locale)
                  : totalPriceLabel(t, locale, appointment.services, totalCents, currency, true)}
            </span>
          </p>
        </dd>
        {Boolean(appointment.resources?.length) && (
          <>
            <dt className="text-muted">{t("resources.title")}</dt>
            <dd>
              <ul className="space-y-1">
                {appointment.resources?.map((r) => (
                  <li key={r.name}>
                    {r.name} × {r.quantity}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
      </dl>

      {!readOnly && (
        <section
          aria-labelledby="drawer-client"
          className="rounded-xl border border-line bg-sunken p-4"
        >
          <h3 id="drawer-client" className="mb-2 font-medium">
            {t("drawer.client")}
          </h3>
          {client.isPending ? (
            <Skeleton className="h-16" />
          ) : client.data &&
            (client.data.client.phone || client.data.client.email || client.data.client.notes) ? (
            <dl className="grid grid-cols-[6rem_1fr] gap-x-3 gap-y-1 text-sm">
              {client.data.client.phone && (
                <>
                  <dt className="text-muted">{t("drawer.client.phone")}</dt>
                  <dd>
                    <a
                      className="hover:underline"
                      href={`tel:${client.data.client.phone.replace(/[^\d+]/g, "")}`}
                    >
                      {client.data.client.phone}
                    </a>
                  </dd>
                </>
              )}
              {client.data.client.email && (
                <>
                  <dt className="text-muted">{t("drawer.client.email")}</dt>
                  <dd className="break-all">
                    <a className="hover:underline" href={`mailto:${client.data.client.email}`}>
                      {client.data.client.email}
                    </a>
                  </dd>
                </>
              )}
              {client.data.client.notes && (
                <>
                  <dt className="text-muted">{t("drawer.client.notes")}</dt>
                  <dd className="whitespace-pre-wrap">{client.data.client.notes}</dd>
                </>
              )}
            </dl>
          ) : null}
          {client.data && !client.data.client.phone && !client.data.client.email && (
            <p className="text-sm text-muted">{t("drawer.client.noContact")}</p>
          )}
          <Link
            to="/admin/clients/$id"
            params={{ id: appointment.clientId }}
            className="mt-3 inline-flex min-h-11 items-center text-sm font-medium text-accent-text hover:underline"
          >
            {t("drawer.client.open")}
          </Link>
        </section>
      )}

      {appointment.sourceCopy && (
        <p className="rounded-lg bg-sunken p-3 text-sm text-muted">
          {t("badge.originalReservation")} {appointment.sourceCopy.groupRef}
        </p>
      )}
      {(!readOnly || appointment.sourceCopy) && (
        <AppointmentContext appointment={appointment} staffName={staffName} readOnly={readOnly} />
      )}
      <div className="space-y-3">
        <TextAreaField
          label={t("drawer.notes")}
          value={notesDraft?.notes ?? savedNotes}
          readOnly={readOnly || saveNotes.isPending}
          onChange={(e) => {
            const notes = e.target.value;
            setNotesDraft((draft) =>
              notes === savedNotes ? null : { original: draft?.original ?? savedNotes, notes },
            );
          }}
        />
        <Button
          variant="secondary"
          loading={saveNotes.isPending}
          disabled={!canSaveNotes}
          onClick={() => {
            if (!notesDraft || !canSaveNotes) return;
            startCalendarWrite(
              queryClient,
              { appointment, notes: notesDraft.notes },
              saveNotes.mutate,
            );
          }}
        >
          {t("drawer.notes.save")}
        </Button>
        {!readOnly && notesNeedReview && (
          <div className="space-y-2 rounded-xl border border-line bg-sunken p-4 text-sm">
            <p role="status">{t("drawer.notes.changed")}</p>
            <p className="font-semibold">{t("drawer.notes.current")}</p>
            <p className="whitespace-pre-wrap break-words">
              {savedNotes || t("drawer.notes.empty")}
            </p>
            <Button
              variant="secondary"
              disabled={writePending || noteNeedsRefresh}
              onClick={() => {
                setNotesDraft((draft) => draft && { ...draft, original: savedNotes });
                saveNotes.reset();
              }}
            >
              {t("drawer.notes.keepDraft")}
            </Button>
          </div>
        )}
        {!readOnly && (notesNeedReview || noteNeedsRefresh) && (
          <Button
            variant="secondary"
            disabled={writePending}
            onClick={() => {
              setNotesDraft(null);
              saveNotes.reset();
              if (noteNeedsRefresh) {
                onReload?.();
                void queryClient.invalidateQueries({ queryKey: ["admin", "calendar"] });
              }
            }}
          >
            {t("badge.discardDraft")}
          </Button>
        )}
      </div>

      {appointment.externallySettled && (
        <p
          className="rounded-xl border border-line bg-sunken p-4 text-sm font-medium"
          role="status"
        >
          {t("pos.billingReview.settlementSaved")}
        </p>
      )}
      {appointment.externalBalance && (
        <p className="rounded-xl border border-line bg-sunken p-4 text-sm" role="status">
          {t("pos.billingReview.externalBalance", {
            paid: formatMoney(appointment.externalBalance.paidInBooksyCents, "EUR", locale),
            due: formatMoney(appointment.externalBalance.dueInCitameCents, "EUR", locale),
          })}
        </p>
      )}
      {appointment.billingReviewReasons &&
        !appointment.externallySettled &&
        appointment.status !== "cancelled" && (
          <section
            aria-labelledby="drawer-billing-review"
            className="space-y-2 rounded-xl border border-line bg-sunken p-4"
          >
            <h3 id="drawer-billing-review" className="font-medium">
              {t("pos.billingReview.title")}
            </h3>
            <BillingReviewReasons reasons={appointment.billingReviewReasons} />
            <p className="text-sm text-muted">{t("pos.billingReview.help")}</p>
            {!readOnly &&
              billingRole === "owner" &&
              !appointment.externalBalance &&
              appointment.services.every((service) => service.currency === "EUR") &&
              !!appointment.unpricedServices?.length &&
              appointment.billingReviewReasons.includes("unknown_amount") && (
                <ImportedPriceReview
                  key={`prices-${appointment.version}`}
                  appointmentId={appointment.id}
                  version={appointment.version}
                  services={appointment.unpricedServices}
                />
              )}
            {!readOnly &&
              billingRole === "owner" &&
              (appointment.billingReviewReasons.includes("paid_in_booksy") ||
                appointment.billingReviewReasons.includes("invoiced_in_booksy") ||
                appointment.billingReviewReasons.includes("booksy_balance_changed") ||
                appointment.billingReviewReasons.includes("unknown_booksy_payment")) && (
                <ImportedSettlementForm
                  key={appointment.version}
                  id={appointment.id}
                  version={appointment.version}
                />
              )}
            {!readOnly &&
              billingRole === "owner" &&
              appointment.billingReviewReasons.includes("unknown_booksy_payment") && (
                <ImportedSettlementForm
                  key={`unpaid-${appointment.version}`}
                  id={appointment.id}
                  version={appointment.version}
                  mode={{ kind: "unpaid" }}
                />
              )}
          </section>
        )}
      {!readOnly && appointment.booksyUnpaidConfirmed && appointment.status !== "cancelled" && (
        <section className="space-y-2 rounded-xl border border-line bg-sunken p-4">
          <p className="text-sm text-muted">{t("pos.billingReview.unpaidConfirmed")}</p>
          {billingRole === "owner" && (
            <ImportedSettlementForm
              key={`correct-payment-${appointment.version}`}
              id={appointment.id}
              version={appointment.version}
            />
          )}
        </section>
      )}
      {!readOnly &&
        billingRole === "owner" &&
        appointment.importedFromBooksy &&
        !appointment.externallySettled &&
        !appointment.externalBalance &&
        appointment.status !== "cancelled" &&
        totalCents > 0 &&
        appointment.services.every(
          (service) => service.currency === "EUR" && !service.sourceUnpriced,
        ) && (
          <ImportedSettlementForm
            key={`partial-${appointment.version}`}
            id={appointment.id}
            version={appointment.version}
            mode={{ kind: "partial", originalTotal: totalCents }}
          />
        )}
      {!readOnly && (appointment.status === "cancelled" || appointment.status === "no_show") && (
        <AppointmentCancellationFee appointmentId={appointment.id} role={billingRole} />
      )}
      {!readOnly && paymentActorId && appointment.hasVisitCheckout && (
        <VisitCheckout
          appointmentId={appointment.id}
          groupId={appointment.itineraryId ?? appointment.visitGroupId ?? appointment.id}
          source={appointment.itineraryId ? "itinerary" : "import"}
          actorId={paymentActorId}
          role={billingRole}
        />
      )}
      {actions.reschedule && moving && (
        <section
          ref={revealOnMount}
          aria-labelledby={reschedulable ? moveHeadingId : undefined}
          className="border-t border-line pt-5"
        >
          {!reschedulable ? (
            <p className="text-sm text-muted">{t("drawer.reschedule.unavailable")}</p>
          ) : (
            <div className="space-y-4">
              <div>
                <h3 id={moveHeadingId} className="text-heading">
                  {t("drawer.reschedule.title")}
                </h3>
                <p className="text-sm text-muted">{t("drawer.reschedule.hint")}</p>
              </div>
              <SlotPicker
                appointmentId={appointment.id}
                serviceIds={serviceIds}
                staffId={appointment.staffId}
                dates={dates}
                timeZone={tz}
                selectedDate={date}
                selectedSlot={slot?.startsAt}
                onMoreDates={
                  days < (salon.data?.maxDaysAhead ?? 60) + 1
                    ? () => setDays((n) => n + PAGE)
                    : undefined
                }
                onChange={({ date: nextDate, slot: nextSlot }) => {
                  setDate(nextDate);
                  setSlot(nextSlot);
                  if (nextSlot) setProblem(null);
                }}
              />
              <label className="flex items-start gap-3">
                <Checkbox
                  className="mt-1 size-5 accent-[var(--accent)]"
                  checked={override}
                  onChange={(e) => setOverride(e.target.checked)}
                />
                <span className="font-medium">{t("drawer.reschedule.override")}</span>
              </label>
              <Button
                disabled={!slot || writePending}
                loading={move.isPending}
                onClick={() =>
                  slot &&
                  startCalendarWrite(
                    queryClient,
                    { appointment, to: slot, override, includeStaff: true },
                    move.mutate,
                  )
                }
              >
                {slot
                  ? t("drawer.reschedule.confirm", {
                      when: `${formatDateLong(localDateOf(slot.startsAt, tz), locale)}, ${formatTime(slot.startsAt, tz, locale)}`,
                    })
                  : t("drawer.reschedule.open")}
              </Button>
            </div>
          )}
        </section>
      )}

      {hasFooter && (
        <SheetFooter data-slot="drawer-footer" className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {canCharge && (
              <AppointmentCheckout
                appointmentId={appointment.id}
                mode="admin"
                role={billingRole}
                primary
                clientDiscount={!appointment.externalBalance}
              />
            )}
            {onRebook && !readOnly && (
              <Button variant="secondary" onClick={() => onRebook(appointment)}>
                {t("calendar.rebook")}
              </Button>
            )}
            {actions.reschedule && !moving && (
              <Button variant="secondary" disabled={writePending} onClick={() => setMoving(true)}>
                {t("drawer.reschedule.open")}
              </Button>
            )}
            {hasStatusActions && (
              <Button
                variant="ghost"
                className="ml-auto"
                aria-expanded={moreOpen}
                aria-controls={moreId}
                onClick={() => setMoreOpen((open) => !open)}
              >
                {t("drawer.more")}
                <ChevronDownIcon
                  className={moreOpen ? "rotate-180 transition-transform" : "transition-transform"}
                />
              </Button>
            )}
          </div>
          {hasStatusActions && (
            <div id={moreId} hidden={!moreOpen}>
              <AppointmentActions
                readOnly={readOnly}
                appointment={appointment}
                role={role}
                ownStaffId={ownStaffId}
                now={now}
                timeZone={timeZone}
                onChanged={onClose}
              />
            </div>
          )}
        </SheetFooter>
      )}
    </div>
  );
}
