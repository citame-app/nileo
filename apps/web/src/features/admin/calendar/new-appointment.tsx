import { ApiError, NetworkError, ResponseShapeError } from "@sob/api-client";
import {
  type Appointment,
  type AppointmentSeriesInput,
  type AppointmentSeriesPreview,
  type CalendarResponse,
  CLIENT_MESSAGE_MAX,
  type CreateAppointmentRequest,
  permissionsFor,
  type StaffAccessPreset,
  type UserRole,
  withStaffPrices,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox, Radio } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { Sheet } from "~/components/ui/sheet";
import { ErrorState } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { ServiceAutocomplete } from "./service-autocomplete";
import {
  fixedCombinationServices,
  matchesFixedCombinationQuote,
} from "~/features/booking/fixed-combination";
import { HomeAddressField, PlacePicker } from "~/features/booking/home-visit";
import { createBookingIntent } from "~/features/booking/intent";
import { BookingPeakPrice, useBookingPeakPrice } from "~/features/booking/peak-price";
import { acceptedServiceQuotes } from "~/features/booking/quotes";
import { appointmentClientEnd } from "~/features/booking/review-card";
import { AttendeePicker } from "~/features/family/family";
import { BookingForms, useBookingForms } from "~/features/intake/booking-forms";
import { useI18n } from "~/i18n/react";
import { adminStaffQuery, clientsQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { formatDateLong, formatDuration, formatMoney, formatTime, localDateOf } from "~/lib/format";
import { availabilityQuery, salonQuery } from "~/lib/queries";
import { minutesIntoLocalDay, zonedInstant } from "~/lib/zoned";
import { describeProblem } from "../problems";
import { useDebounced } from "../use-debounced";
import { calendarCreateKey, rememberLocalCreation } from "./appointment-writes";
import { emptyGuest, GroupGuests, type GuestDraft, guestRequest } from "./group-guests";
import {
  buildWalkInRequest,
  validateWalkIn,
  type WalkInErrors,
  type WalkInValues,
} from "./walk-in";

export interface NewAppointmentInitial {
  staffId?: string;
  date: string;
  minutesOfDay?: number;
  /** "Book again": start from this client and these services. */
  clientId?: string;
  clientName?: string;
  serviceIds?: string[];
}

type DraftInitial = Required<Pick<NewAppointmentInitial, "staffId" | "date" | "minutesOfDay">> &
  Pick<NewAppointmentInitial, "clientId" | "clientName" | "serviceIds">;

const hhmm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

function resolveStart(date: string, time: string, timeZone: string): string {
  if (!date || !time) return "";
  try {
    const value = zonedInstant(date, time, timeZone);
    const [hour = "", minute = ""] = time.split(":");
    if (
      localDateOf(value, timeZone) !== date ||
      minutesIntoLocalDay(value, timeZone) !== Number(hour) * 60 + Number(minute)
    )
      return "";
    return value;
  } catch {
    return "";
  }
}

type NewAppointmentProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: NewAppointmentInitial;
  role: UserRole;
  ownStaffId: string | null;
  accessPreset?: StaffAccessPreset | null;
  onCreated?: (appointment: Appointment) => void;
};

const CLIENT_MODES = [
  { mode: "existing", label: "walkin.client.existing" },
  { mode: "new", label: "walkin.client.new" },
  { mode: "none", label: "walkin.client.anonymous" },
] as const;

export function NewAppointmentSheet({ open, ownStaffId, ...props }: NewAppointmentProps) {
  if (!open) return null;
  const initial = {
    date: props.initial.date,
    minutesOfDay: props.initial.minutesOfDay ?? 9 * 60,
    staffId: props.initial.staffId ?? ownStaffId ?? "",
    ...(props.initial.clientId
      ? { clientId: props.initial.clientId, clientName: props.initial.clientName ?? "" }
      : {}),
    ...(props.initial.serviceIds?.length ? { serviceIds: props.initial.serviceIds } : {}),
  };
  return <AppointmentDraft key={JSON.stringify(initial)} {...props} initial={initial} />;
}

function AppointmentDraft({
  onOpenChange,
  initial,
  role,
  accessPreset,
  onCreated,
}: Omit<NewAppointmentProps, "open" | "initial" | "ownStaffId"> & {
  initial: DraftInitial;
}) {
  const { t, locale, timeZone: contextTimeZone } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const salon = useQuery(salonQuery);
  const timeZone = salon.data?.timezone ?? contextTimeZone;
  const services = useQuery({
    queryKey: ["appointment-catalog"],
    queryFn: async () => (await api().appointments.catalog()).services,
  });
  const staff = useQuery(adminStaffQuery);
  const combinations = useQuery({
    queryKey: ["admin", "booking-combinations"],
    queryFn: () => api().combinations.forBooking(),
  });
  const [combinationId, setCombinationId] = useState("");
  const granularity = salon.data?.slotGranularityMinutes ?? 15;
  const servicesRef = useRef<HTMLInputElement>(null);
  const timeRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const submitting = useRef(false);
  const requests = useRef(new Map<string, CreateAppointmentRequest>());

  const [values, setValues] = useState<WalkInValues>({
    clientMode: "existing",
    clientId: initial.clientId ?? "",
    newName: "",
    newPhone: "",
    serviceIds: initial.serviceIds ?? [],
    staffId: initial.staffId,
    startsAt: "",
    notes: "",
    clientMessage: "",
    override: true,
  });
  const [waiver, setWaiver] = useState("");
  const [attendeeId, setAttendeeId] = useState("");
  const [homePostcode, setHomePostcode] = useState<string | undefined>(undefined);
  const [homeAddress, setHomeAddress] = useState("");
  const [intent] = useState(() => createBookingIntent());
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(hhmm(initial.minutesOfDay));
  const [search, setSearch] = useState("");
  const [pickedName, setPickedName] = useState(initial.clientName ?? "");
  const [showErrors, setShowErrors] = useState(false);
  const [failure, setFailure] = useState<ReturnType<typeof describeProblem> | null>(null);
  /** Who holds the time that was refused, when the calendar already shows it. */
  const [takenBy, setTakenBy] = useState<{ client: string; same: boolean } | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [cadence, setCadence] = useState<"none" | "weekly" | "monthly">("none");
  const [interval, setInterval] = useState("1");
  const [count, setCount] = useState("3");
  const intake = useBookingForms({
    serviceIds: values.serviceIds,
    enabled: values.serviceIds.length > 0,
    team: true,
    subjectKey:
      values.clientMode === "existing"
        ? values.clientId
        : values.clientMode === "none"
          ? "walkin:anonymous"
          : `walkin:${values.newName}:${values.newPhone}`,
    clientId: values.clientMode === "existing" ? values.clientId || undefined : undefined,
    series: cadence !== "none",
  });
  const [seriesError, setSeriesError] = useState(false);
  const [groupMode, setGroupMode] = useState(false);
  const [guests, setGuests] = useState<GuestDraft[]>([]);
  const [groupErrors, setGroupErrors] = useState(false);
  const [overbookAsk, setOverbookAsk] = useState(false);
  const groupId = useRef(crypto.randomUUID());
  const canOverbook = permissionsFor(role, accessPreset).overbook;
  const [discardIntake, setDiscardIntake] = useState(false);
  const [review, setReview] = useState<{
    signature: string;
    input: AppointmentSeriesInput;
    data: AppointmentSeriesPreview;
    key: string;
  } | null>(null);
  const [manualEnd, setManualEnd] = useState<{ key: string; time: string }>();
  const endKey = JSON.stringify([
    date,
    time,
    values.staffId,
    values.serviceIds,
    combinationId,
    cadence,
    groupMode,
  ]);
  const editableEnd = !combinationId && cadence === "none" && !groupMode;
  const editedEnd = editableEnd && manualEnd?.key === endKey ? manualEnd.time : undefined;
  const signature = JSON.stringify({
    editedEnd,
    intake: intake.payload,
    values,
    date,
    time,
    waiver,
    cadence,
    combinationId,
    interval,
    count,
    timeZone,
    guests: groupMode ? guests : [],
  });
  const reviewed = review?.signature === signature ? review : null;
  const recoverable = requests.current.has(signature);
  const unavailableVisit = reviewed?.data.occurrences.some((occurrence) => !occurrence.available);
  const seriesHasSurcharge = reviewed?.data.occurrences.some(
    (occurrence) => occurrence.peakSurchargeCents,
  );

  const debounced = useDebounced(search.trim());
  const clients = useQuery({
    ...clientsQuery({ search: debounced, pageSize: 8, sort: "name", order: "asc" }),
    enabled: values.clientMode === "existing" && debounced.length >= 1,
  });

  const activeStaff = (staff.data ?? []).filter((s) => s.active);
  const activeCombinations =
    combinations.data?.combinations.filter(
      (row) =>
        fixedCombinationServices(row, services.data ?? []) &&
        row.fixedTerms?.staffIds.some((id) => activeStaff.some((staff) => staff.id === id)),
    ) ?? [];
  const selectedCombo = activeCombinations.find((row) => row.id === combinationId);
  const selectionChanged = Boolean(
    selectedCombo &&
    (selectedCombo.serviceIds.length !== values.serviceIds.length ||
      selectedCombo.serviceIds.some((id, index) => id !== values.serviceIds[index])),
  );
  const applicableStaff = selectedCombo?.fixedTerms
    ? activeStaff.filter((member) => selectedCombo.fixedTerms?.staffIds.includes(member.id))
    : activeStaff;
  const chosenStaff = applicableStaff.find((s) => s.id === values.staffId);
  const offered = (services.data ?? []).filter((s) => chosenStaff?.serviceIds.includes(s.id));
  const listed = combinationId
    ? !selectionChanged && chosenStaff && selectedCombo
      ? (fixedCombinationServices(selectedCombo, services.data ?? []) ?? [])
      : []
    : values.serviceIds.flatMap((id) => {
        const s = offered.find((s) => s.id === id);
        return s ? [s] : [];
      });
  function chooseCombination(id: string) {
    const next = activeCombinations.find((row) => row.id === id);
    setCombinationId(next?.id ?? "");
    const eligible = activeStaff.filter((member) => next?.fixedTerms?.staffIds.includes(member.id));
    setValues((prior) => ({
      ...prior,
      serviceIds: next?.serviceIds ?? [],
      staffId: eligible.some((member) => member.id === prior.staffId)
        ? prior.staffId
        : (eligible[0]?.id ?? prior.staffId),
    }));
    if (next) setCadence("none");
  }
  const chosen = combinationId ? listed : withStaffPrices(listed, chosenStaff?.id);
  const listedMinutes = chosen.reduce((sum, s) => sum + s.durationMinutes, 0);
  const offeredTimes = useQuery({
    ...availabilityQuery({
      date,
      team: true,
      combinationId: selectedCombo?.id,
      serviceIds: values.serviceIds,
      staffId: chosenStaff?.id,
    }),
    enabled: Boolean(date && selectedCombo && chosenStaff && !selectionChanged),
  });
  const comboSlots = offeredTimes.data?.slots ?? [];
  const startsAt = resolveStart(date, time, timeZone);
  const last = chosen.at(-1);
  const automatic =
    chosen.reduce((sum, service) => sum + service.bufferMinutes, listedMinutes) -
      (last?.bufferMinutes ?? 0) || 15;
  const estimatedEnd = startsAt
    ? new Date(Date.parse(startsAt) + automatic * 60000).toISOString()
    : "";
  const endTime =
    editedEnd ?? (estimatedEnd ? hhmm(minutesIntoLocalDay(estimatedEnd, timeZone)) : "");
  const editedInstant =
    editedEnd !== undefined && estimatedEnd
      ? resolveStart(localDateOf(estimatedEnd, timeZone), endTime, timeZone)
      : "";
  const delta =
    editedEnd === undefined ? 0 : (Date.parse(editedInstant) - Date.parse(estimatedEnd)) / 60000;
  const adjusted = (last?.durationMinutes ?? 15) + delta;
  const invalidEnd =
    !Number.isInteger(adjusted) ||
    adjusted <= 0 ||
    adjusted > 1440 ||
    !!(
      last?.processing && adjusted <= last.processing.startsAfterMinutes + last.processing.minutes
    );
  const totalMinutes = listedMinutes + (invalidEnd || !last ? 0 : delta);
  const blockMinutes = chosen.reduce((sum, service) => sum + service.bufferMinutes, totalMinutes);
  const endsAt =
    !invalidEnd && startsAt && chosen.length && chosen.length === values.serviceIds.length
      ? new Date(Date.parse(startsAt) + blockMinutes * 60_000).toISOString()
      : "";
  const checkout = endsAt && appointmentClientEnd({ startsAt, endsAt, services: chosen });
  function displayEnd(instant: string) {
    const day = localDateOf(instant, timeZone);
    const clock = formatTime(instant, timeZone, locale);
    return day === date ? clock : `${formatDateLong(day, locale)} · ${clock}`;
  }
  const peak = useBookingPeakPrice(
    chosen.map((service) => service.id),
    cadence === "none" ? startsAt : undefined,
    true,
    combinationId || undefined,
    combinationId ? undefined : chosenStaff?.id,
  );
  const matchesCombination =
    !combinationId || matchesFixedCombinationQuote(selectedCombo, chosen, peak.data);
  const peakReady = peak.isSuccess && !peak.isFetching && matchesCombination;
  const surchargeCents =
    peak.data?.services.reduce((sum, service) => sum + service.surchargeCents, 0) ?? 0;
  const totalCents = chosen.reduce((sum, s) => sum + s.priceCents, 0) + surchargeCents;

  const preview = useMutation({
    mutationFn: async (request: { signature: string; input: AppointmentSeriesInput }) => ({
      ...request,
      data: await api().appointmentSeries.preview(request.input),
      key: review?.signature === request.signature ? review.key : crypto.randomUUID(),
    }),
    onSuccess: setReview,
    onError: (error) => setFailure(describeProblem(error)),
  });
  const grouped = groupMode && guests.length > 0 && cadence === "none" && !combinationId;
  /** Keep "More options" open while one of them is in use, so nothing set stays hidden. */
  const advancedInUse =
    groupMode ||
    cadence !== "none" ||
    Boolean(values.clientMessage?.trim()) ||
    Boolean(waiver.trim()) ||
    !values.override;
  const create = useMutation({
    mutationKey: calendarCreateKey,
    mutationFn: async ({
      startsAt,
      draft,
      overbook = false,
    }: {
      startsAt: string;
      draft: string;
      overbook?: boolean;
    }) => {
      const previous = overbook ? undefined : requests.current.get(draft);
      if (previous) return api().appointments.create(previous);
      if (!intake.ready) throw new Error("Complete the current forms");
      if (grouped) {
        const main = buildWalkInRequest({ ...values, startsAt }, t("walkin.client.anonymous"));
        const others = guests.map(guestRequest);
        if (others.some((guest) => guest === null)) throw new Error("Complete every person");
        const result = await api().appointments.createGroup({
          id: groupId.current,
          startsAt,
          guests: [
            {
              ...(main.clientId ? { clientId: main.clientId } : { client: main.client }),
              staffId: main.staffId,
              serviceIds: main.serviceIds,
              ...(main.notes ? { notes: main.notes } : {}),
            },
            ...others.flatMap((guest) => (guest ? [guest] : [])),
          ],
          ...(main.clientMessage ? { clientMessage: main.clientMessage } : {}),
          ...(main.override ? { override: true } : {}),
          ...(overbook ? { overbook: true } : {}),
        });
        rememberLocalCreation(result.appointments.map((row) => row.id));
        const first = result.appointments[0];
        if (!first) throw new Error("The group has no appointments");
        return first;
      }
      if (cadence !== "none") {
        if (!reviewed) throw new Error("Review the recurring visits first");
        const series = await api().appointmentSeries.create({
          ...reviewed.input,
          reviewHash: reviewed.data.reviewHash,
          idempotencyKey: reviewed.key,
          ...(seriesHasSurcharge
            ? {
                peakPriceReviews: reviewed.data.occurrences.map(
                  (slot) => slot.peakPriceReview ?? null,
                ),
              }
            : {}),
        });
        rememberLocalCreation(series.appointments.map((row) => row.id));
        const first = series.appointments[0];
        if (!first) throw new Error("The series has no appointments");
        return first;
      }
      if (!peakReady || peak.data?.startsAt !== startsAt)
        throw new Error("Review the current price for this time");
      const request = {
        ...intake.payload,
        ...(peak.data.review ? { peakPriceReview: peak.data.review } : {}),
        ...(peak.data.combination ? { combination: peak.data.combination } : {}),
        ...buildWalkInRequest({ ...values, startsAt }, t("walkin.client.anonymous")),
        ...(values.clientMode === "existing" && values.clientId && attendeeId
          ? { attendeeId }
          : {}),
        ...(homePostcode && !combinationId
          ? { homeVisit: { address: homeAddress.trim(), postcode: homePostcode } }
          : {}),
        ...(delta ? { lastServiceMinutes: adjusted } : {}),
        serviceQuotes: acceptedServiceQuotes(chosen),
        ...(waiver.trim() ? { protectionWaiverReason: waiver.trim() } : {}),
        ...(overbook ? { overbook: true } : {}),
      };
      const packet = { ...request, id: intent(request) };
      requests.current.set(draft, packet);
      return api().appointments.create(packet);
    },
    onSuccess: (appointment, { draft }) => {
      rememberLocalCreation([appointment.id]);
      requests.current.delete(draft);
      toast.success(
        grouped
          ? t("bookingControls.group.created", { count: guests.length + 1 })
          : cadence === "none"
            ? t("calendar.toast.created")
            : t("series.created", { count: Number(count) }),
      );
      groupId.current = crypto.randomUUID();
      void queryClient.invalidateQueries({ queryKey: ["admin"] });
      void queryClient.invalidateQueries({ queryKey: ["appointments"] });
      void queryClient.invalidateQueries({ queryKey: ["availability"] });
      onCreated?.(appointment);
      onOpenChange(false);
    },
    onError: (error, { draft }) => {
      if (!(
        error instanceof NetworkError ||
        error instanceof ResponseShapeError ||
        (error instanceof ApiError && error.status >= 500)
      )) {
        requests.current.delete(draft);
      }
      if (error instanceof ApiError && error.code === "peak_price_changed") {
        if (cadence === "none") void peak.refetch();
        else setReview(null);
        return;
      }
      if (error instanceof ApiError && error.code === "intake_required") void intake.refresh();
      // A full calendar can be overridden by reception after an explicit confirmation.
      if (
        error instanceof ApiError &&
        error.code === "slot_taken" &&
        canOverbook &&
        cadence === "none"
      )
        setOverbookAsk(true);
      const problem = describeProblem(error);
      setFailure(problem);
      setTakenBy(
        error instanceof ApiError && error.code === "slot_taken"
          ? occupiedBy(queryClient, values.staffId, startsAt, blockMinutes, values.clientId)
          : null,
      );
      if (problem.recovery === "reload") {
        void queryClient.invalidateQueries({ queryKey: ["appointment-catalog"] });
        void queryClient.invalidateQueries({ queryKey: ["admin", "booking-combinations"] });
        void queryClient.invalidateQueries({ queryKey: ["admin", "staff"] });
        void queryClient.invalidateQueries({ queryKey: ["availability"] });
      }
      if (
        cadence !== "none" &&
        (problem.recovery === "reload" || problem.recovery === "pickAnotherTime")
      )
        setReview(null);
      if (problem.recovery === "pickAnotherTime") timeRef.current?.focus();
      void queryClient.invalidateQueries({ queryKey: ["admin", "calendar"] });
    },
  });

  async function runSubmission(request: () => Promise<unknown>) {
    if (submitting.current) return;
    submitting.current = true;
    try {
      await request();
    } catch {
      // Mutation callbacks present the error and keep the draft available for retry.
    } finally {
      submitting.current = false;
    }
  }

  function submit() {
    if (invalidEnd || submitting.current || unavailableVisit) return;
    if (requests.current.has(signature)) {
      void runSubmission(() => create.mutateAsync({ startsAt, draft: signature }));
      return;
    }
    const found = validateWalkIn({ ...values, startsAt });
    setShowErrors(Object.keys(found).length > 0);
    setFailure(null);
    setTakenBy(null);
    const validSeries =
      Number.isInteger(Number(interval)) &&
      Number(interval) >= 1 &&
      Number(interval) <= 12 &&
      Number.isInteger(Number(count)) &&
      Number(count) >= 2 &&
      Number(count) <= 12;
    setSeriesError(cadence !== "none" && !validSeries);
    const incompleteGroup = grouped && guests.some((guest) => guestRequest(guest) === null);
    setGroupErrors(incompleteGroup);
    if (
      Object.keys(found).length !== 0 ||
      (cadence !== "none" && !validSeries) ||
      !intake.ready ||
      incompleteGroup
    )
      return;
    if (cadence !== "none" && !reviewed) {
      const { id: _id, ...booking } = buildWalkInRequest(
        { ...values, startsAt },
        t("walkin.client.anonymous"),
      );
      const input = {
        ...intake.payload,
        ...booking,
        serviceQuotes: acceptedServiceQuotes(chosen),
        cadence,
        interval: Number(interval),
        count: Number(count),
        ...(waiver.trim() ? { protectionWaiverReason: waiver.trim() } : {}),
      };
      void runSubmission(() =>
        preview.mutateAsync({
          signature,
          input,
        }),
      );
    } else if (cadence !== "none" || peakReady)
      void runSubmission(() => create.mutateAsync({ startsAt, draft: signature }));
  }

  const errors = useMemo(
    () =>
      showErrors ? validateWalkIn({ ...values, startsAt: resolveStart(date, time, timeZone) }) : {},
    [showErrors, values, date, time, timeZone],
  );
  const set = <K extends keyof WalkInValues>(key: K, value: WalkInValues[K]) =>
    setValues((v) => ({ ...v, [key]: value }));
  const errorText = (key: keyof WalkInErrors) =>
    errors[key] ? t(`walkin.error.${key}` as "walkin.error.client") : undefined;

  const close = () => {
    if (submitting.current) return;
    if (intake.dirty) setDiscardIntake(true);
    else onOpenChange(false);
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (next) onOpenChange(true);
        else close();
      }}
      title={t("walkin.title")}
      description={t("walkin.description")}
      // Reception checks the rest of the day while filling this in.
      dimBackground={false}
      footer={
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-end">
          <p className="text-sm sm:mr-auto" aria-live="polite">
            {checkout && (
              <span className="block tabular-nums">
                <strong>{t("walkin.checkout", { time: displayEnd(checkout) })}</strong>
                {endsAt !== checkout && (
                  <span className="text-muted">
                    {" "}
                    · <span>{t("walkin.freeAt", { time: displayEnd(endsAt) })}</span>
                  </span>
                )}
              </span>
            )}
            <span className="text-muted">{t("walkin.footerTotal")}</span>{" "}
            <span className="font-semibold tabular-nums">
              {t("walkin.total", {
                duration: formatDuration(totalMinutes, locale),
                price: formatMoney(
                  totalCents,
                  (chosen[0] ?? offered[0])?.currency ?? "EUR",
                  locale,
                ),
              })}
            </span>
            {chosen.length === 0 && chosenStaff && offered.length > 0 && (
              <button
                type="button"
                className="block min-h-11 font-medium underline underline-offset-4"
                onClick={() => {
                  servicesRef.current?.focus();
                  servicesRef.current?.scrollIntoView?.({ block: "start" });
                }}
              >
                {t("walkin.selectServices")}
              </button>
            )}
          </p>
          <Button
            variant="secondary"
            onClick={close}
            disabled={create.isPending || preview.isPending}
          >
            {t("admin.cancel")}
          </Button>
          <Button
            loading={create.isPending || preview.isPending}
            disabled={
              invalidEnd ||
              (!recoverable &&
                (!intake.ready ||
                  unavailableVisit ||
                  (cadence === "none" && peak.isFetching) ||
                  (cadence === "none" &&
                    !combinationId &&
                    Boolean(homePostcode) &&
                    homeAddress.trim().length < 5)))
            }
            type="submit"
            form={formId}
          >
            {grouped
              ? t("bookingControls.group.submit")
              : cadence === "none"
                ? t("walkin.submit")
                : reviewed
                  ? t("series.confirm", { count: Number(count) })
                  : t("series.review")}
          </Button>
        </div>
      }
    >
      <form
        id={formId}
        method="post"
        className="space-y-6"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {failure && (
          <div
            role="alert"
            className="rounded-lg border border-danger-fg/40 bg-danger-soft p-3 text-danger-fg"
          >
            <p className="font-medium">
              {takenBy
                ? t(takenBy.same ? "walkin.slotTaken.same" : "walkin.slotTaken.by", {
                    client: takenBy.client,
                  })
                : t(failure.messageKey)}
            </p>
          </div>
        )}

        <fieldset className="space-y-3">
          <legend className="mb-1 text-sm font-medium">{t("walkin.client")}</legend>
          <div className="flex gap-2">
            {CLIENT_MODES.map(({ mode, label }) => (
              <label key={mode} className="relative flex-1">
                <Radio
                  name="client-mode"
                  className="peer absolute inset-0 m-0 size-full cursor-pointer opacity-0"
                  checked={values.clientMode === mode}
                  onChange={() => set("clientMode", mode)}
                  aria-label={t(label)}
                />
                <span className="flex min-h-11 items-center justify-center rounded-md border border-line-strong px-1 text-center text-sm font-medium peer-checked:border-accent peer-checked:bg-accent-soft peer-checked:text-accent-soft-fg peer-focus-visible:outline-3 peer-focus-visible:outline-ring">
                  {t(label)}
                </span>
              </label>
            ))}
          </div>

          {values.clientMode === "existing" ? (
            <>
              <TextField
                label={t("walkin.client.search")}
                type="search"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  set("clientId", "");
                  setAttendeeId("");
                }}
                error={errorText("client")}
                autoComplete="off"
              />
              {values.clientId && (
                <p className="text-sm font-medium text-success-fg">
                  {t("walkin.client.selected", { name: pickedName })}
                </p>
              )}
              {values.clientId &&
                cadence === "none" &&
                permissionsFor(role, accessPreset).clients && (
                  <AttendeePicker
                    key={values.clientId}
                    scope={{ clientId: values.clientId }}
                    selfLabel={pickedName}
                    value={attendeeId}
                    onChange={setAttendeeId}
                  />
                )}
              {debounced.length >= 1 && clients.data && (
                <fieldset className="space-y-1">
                  <legend className="sr-only">{t("walkin.client.results")}</legend>
                  {clients.data.clients.length === 0 && (
                    <p className="text-sm text-muted">{t("walkin.client.none")}</p>
                  )}
                  {clients.data.clients.map((client) => (
                    <label
                      key={client.id}
                      className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-line px-3 hover:bg-sunken has-[:checked]:border-accent has-[:checked]:bg-accent-soft"
                    >
                      <Radio
                        name="client"
                        checked={values.clientId === client.id}
                        onChange={() => {
                          set("clientId", client.id);
                          setPickedName(client.name);
                          setAttendeeId("");
                        }}
                      />
                      <span>
                        <span className="font-medium">{client.name}</span>
                        {client.phone && (
                          <span className="ml-2 text-sm text-muted">{client.phone}</span>
                        )}
                      </span>
                    </label>
                  ))}
                </fieldset>
              )}
            </>
          ) : values.clientMode === "none" ? (
            <p className="text-sm text-muted">{t("walkin.client.anonymousHint")}</p>
          ) : (
            <>
              <TextField
                label={t("walkin.client.name")}
                value={values.newName}
                onChange={(e) => set("newName", e.target.value)}
                error={errorText("client")}
                autoComplete="off"
              />
              <TextField
                label={t("walkin.client.phone")}
                type="tel"
                value={values.newPhone}
                onChange={(e) => set("newPhone", e.target.value)}
                error={errorText("phone")}
                autoComplete="off"
              />
            </>
          )}
        </fieldset>

        <SelectField
          label={t("walkin.staff")}
          value={values.staffId}
          disabled={role === "staff" && !permissionsFor(role, accessPreset).allCalendars}
          options={[
            { value: "", label: "-", disabled: true },
            ...applicableStaff.map((s) => ({ value: s.id, label: s.displayName })),
          ]}
          onChange={(value) =>
            setValues((v) => ({
              ...v,
              staffId: value,
              serviceIds: combinationId ? v.serviceIds : [],
            }))
          }
          error={errorText("staff")}
        />

        <fieldset className="space-y-1">
          <legend className="mb-1 text-sm font-medium">{t("walkin.services")}</legend>
          {combinations.isError &&
            !(combinations.error instanceof ApiError && combinations.error.status === 404) && (
              <ErrorState error={combinations.error} onRetry={() => void combinations.refetch()} />
            )}
          {(activeCombinations.length > 0 || combinationId) && (
            <SelectField
              label={t("combinations.title")}
              value={combinationId}
              options={[
                { value: "", label: t("combinations.individual") },
                ...activeCombinations.map((row) => ({ value: row.id, label: row.name })),
              ]}
              onChange={chooseCombination}
              disabled={create.isPending}
            />
          )}
          {!combinationId && chosenStaff && offered.length === 0 && (
            <p className="text-sm text-muted">{t("walkin.services.none")}</p>
          )}
          {!combinationId && chosenStaff && offered.length > 0 && (
            <ServiceAutocomplete
              key={chosenStaff.id}
              staffId={chosenStaff.id}
              inputRef={servicesRef}
              catalog={offered}
              allCatalog={services.data ?? []}
              selected={values.serviceIds}
              onChange={(ids) => set("serviceIds", ids)}
              disabled={create.isPending}
            />
          )}
          {combinationId &&
            (!selectedCombo ||
              selectionChanged ||
              (peak.isSuccess && !peak.isFetching && !matchesCombination)) && (
              <p role="alert" className="text-sm text-danger-fg">
                {t("combinations.priceChanged")}
              </p>
            )}
          {errors.services && (
            <p role="alert" className="text-sm font-medium text-danger-fg">
              {errorText("services")}
            </p>
          )}
        </fieldset>

        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            label={t("walkin.date")}
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            error={errors.time ? errorText("time") : undefined}
          />
          <TextField
            ref={timeRef}
            label={t("walkin.time")}
            type="time"
            step={granularity * 60}
            value={time}
            onChange={(e) => setTime(e.target.value)}
            hint={t("walkin.timeHint", { minutes: granularity })}
          />
          <TextField
            type="time"
            label={t("walkin.endTime")}
            value={endTime}
            readOnly={!editableEnd}
            disabled={!startsAt}
            onChange={(e) => setManualEnd({ key: endKey, time: e.target.value })}
            error={invalidEnd ? t("walkin.endInvalid") : undefined}
          />
        </div>

        {combinationId && offeredTimes.isError && (
          <ErrorState error={offeredTimes.error} onRetry={() => void offeredTimes.refetch()} />
        )}
        {combinationId && comboSlots.length > 0 && (
          <SelectField
            name="combinationTime"
            label={t("combinations.availableTimes")}
            value={
              comboSlots.find((slot) => hhmm(minutesIntoLocalDay(slot.startsAt, timeZone)) === time)
                ?.startsAt ?? ""
            }
            options={[
              { value: "", label: t("combinations.chooseTime"), disabled: true },
              ...comboSlots.map((slot) => ({
                value: slot.startsAt,
                label: formatTime(slot.startsAt, timeZone, locale),
              })),
            ]}
            onChange={(startsAt) => setTime(hhmm(minutesIntoLocalDay(startsAt, timeZone)))}
          />
        )}

        {create.error instanceof ApiError && create.error.code === "peak_price_changed" && (
          <p role="alert">{t("bookingPeak.changed")}</p>
        )}
        {cadence === "none" && (matchesCombination || peak.isError) && (
          <BookingPeakPrice quote={peak} currency={chosen[0]?.currency ?? "EUR"} />
        )}

        {cadence === "none" && !combinationId && (
          <PlacePicker services={chosen} postcode={homePostcode} onChange={setHomePostcode} />
        )}
        {cadence === "none" && !combinationId && homePostcode && (
          <HomeAddressField postcode={homePostcode} value={homeAddress} onChange={setHomeAddress} />
        )}

        <TextAreaField
          label={t("walkin.notes")}
          value={values.notes}
          onChange={(e) => set("notes", e.target.value)}
        />

        <BookingForms state={intake} />
        <details
          className="booking-more rounded-lg border border-line"
          open={moreOpen || advancedInUse}
          onToggle={(event) => setMoreOpen(event.currentTarget.open)}
        >
          <summary className="flex min-h-11 cursor-pointer items-center px-4 text-sm font-medium">
            {t("walkin.moreOptions")}
          </summary>
          <div className="space-y-6 border-t border-line p-4">
            <fieldset className="min-w-0 space-y-4 rounded-lg border border-line p-4">
              <legend className="px-1 text-sm font-medium">
                {t("bookingControls.group.title")}
              </legend>
              {cadence !== "none" || combinationId ? (
                <p className="text-sm text-muted">{t("bookingControls.group.unavailable")}</p>
              ) : (
                <>
                  <label className="flex items-start gap-3">
                    <Checkbox
                      className="mt-1 size-5 accent-[var(--accent)]"
                      checked={groupMode}
                      disabled={create.isPending}
                      onChange={(event) => {
                        const next = event.currentTarget.checked;
                        setGroupMode(next);
                        if (next && guests.length === 0) setGuests([emptyGuest(values.staffId)]);
                      }}
                    />
                    <span>
                      <span className="font-medium">{t("bookingControls.group.toggle")}</span>
                      <span className="block text-sm text-muted">
                        {t("bookingControls.group.help")}
                      </span>
                    </span>
                  </label>
                  {groupMode && (
                    <GroupGuests
                      guests={guests}
                      onChange={setGuests}
                      staff={activeStaff}
                      services={services.data ?? []}
                      disabled={create.isPending}
                      showErrors={groupErrors}
                    />
                  )}
                </>
              )}
            </fieldset>
            {cadence === "none" && (
              <TextAreaField
                label={t("calendar.clientMessage.label")}
                hint={t("calendar.clientMessage.hint")}
                maxLength={CLIENT_MESSAGE_MAX}
                value={values.clientMessage ?? ""}
                onChange={(e) => set("clientMessage", e.target.value)}
              />
            )}
            <fieldset
              hidden={Boolean(combinationId)}
              className="min-w-0 space-y-4 rounded-lg border border-line p-4"
            >
              <legend className="px-1 text-sm font-medium">{t("series.repeat")}</legend>
              <SelectField
                label={t("series.repeat")}
                value={cadence}
                onChange={(v) => setCadence(v as typeof cadence)}
                options={[
                  { value: "none", label: t("series.none") },
                  { value: "weekly", label: t("series.weekly") },
                  { value: "monthly", label: t("series.monthly") },
                ]}
              />
              {cadence !== "none" && (
                <>
                  <p className="text-sm text-muted">{t("series.help")}</p>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <TextField
                      label={t("series.interval")}
                      hint={t(
                        cadence === "weekly" ? "series.intervalWeeks" : "series.intervalMonths",
                      )}
                      type="number"
                      min={1}
                      max={12}
                      step={1}
                      value={interval}
                      onChange={(e) => setInterval(e.target.value)}
                    />
                    <TextField
                      label={t("series.count")}
                      type="number"
                      min={2}
                      max={12}
                      step={1}
                      value={count}
                      onChange={(e) => setCount(e.target.value)}
                    />
                  </div>
                  {seriesError && (
                    <p role="alert" className="text-sm text-danger-fg">
                      {t("series.validation")}
                    </p>
                  )}
                  {reviewed && (
                    <section
                      aria-label={t("series.dates")}
                      className="space-y-3"
                      aria-live="polite"
                    >
                      {!reviewed.data.occurrences.some(
                        (occurrence) => occurrence.peakSurchargeCents,
                      ) && (
                        <p className="text-sm font-medium">
                          {t("series.price", {
                            price: formatMoney(
                              reviewed.data.perVisitCents,
                              reviewed.data.currency,
                              locale,
                            ),
                          })}
                        </p>
                      )}
                      <ol className="space-y-2">
                        {reviewed.data.occurrences.map((o) => (
                          <li key={o.startsAt} className="rounded-md bg-sunken p-3 text-sm">
                            <p>
                              {formatDateLong(
                                localDateOf(o.startsAt, reviewed.data.timezone),
                                locale,
                              )}{" "}
                              · {formatTime(o.startsAt, reviewed.data.timezone, locale)}
                            </p>
                            {reviewed.data.occurrences.some(
                              (occurrence) => occurrence.peakSurchargeCents,
                            ) && (
                              <p>
                                {formatMoney(
                                  o.priceCents ?? reviewed.data.perVisitCents,
                                  reviewed.data.currency,
                                  locale,
                                )}
                                {o.peakSurchargeCents
                                  ? ` · ${t("bookingPeak.surcharge", {
                                      amount: formatMoney(
                                        o.peakSurchargeCents,
                                        reviewed.data.currency,
                                        locale,
                                      ),
                                    })}`
                                  : null}
                              </p>
                            )}
                            <p className={o.available ? "text-success-fg" : "text-danger-fg"}>
                              {t(o.available ? "series.available" : "series.unavailable")}
                            </p>
                          </li>
                        ))}
                      </ol>
                      <Button
                        variant="secondary"
                        loading={preview.isPending}
                        disabled={create.isPending}
                        onClick={() =>
                          void runSubmission(() =>
                            preview.mutateAsync({ signature, input: reviewed.input }),
                          )
                        }
                      >
                        {t("series.refresh")}
                      </Button>
                    </section>
                  )}
                </>
              )}
            </fieldset>
            <label className="flex items-start gap-3">
              <Checkbox
                className="mt-1 size-5 accent-[var(--accent)]"
                checked={values.override}
                onChange={(e) => set("override", e.target.checked)}
              />
              <span>
                <span className="font-medium">{t("walkin.override")}</span>
                <span className="block text-sm text-muted">{t("walkin.override.hint")}</span>
              </span>
            </label>
            {/* Rarely needed, so it follows the booking itself instead of coming before the client. */}
            {permissionsFor(role, accessPreset).refunds && (
              <TextField
                label={t("protection.waiver")}
                value={waiver}
                maxLength={300}
                hint={t("protection.waiverHelp")}
                onChange={(e) => setWaiver(e.target.value)}
              />
            )}
          </div>
        </details>
      </form>
      <ConfirmDialog
        open={overbookAsk}
        onOpenChange={setOverbookAsk}
        title={t("bookingControls.overbook.title")}
        description={t("bookingControls.overbook.body")}
        confirmLabel={t("bookingControls.overbook.confirm")}
        cancelLabel={t("admin.cancel")}
        pending={create.isPending}
        onConfirm={() => {
          setOverbookAsk(false);
          setFailure(null);
          void runSubmission(() =>
            create.mutateAsync({ startsAt, draft: signature, overbook: true }),
          );
        }}
      />
      <ConfirmDialog
        open={discardIntake}
        onOpenChange={setDiscardIntake}
        title={t("intake.discard")}
        description={t("admin.unsaved.body")}
        confirmLabel={t("intake.discard")}
        cancelLabel={t("admin.cancel")}
        destructive
        onConfirm={() => {
          intake.reset();
          setDiscardIntake(false);
          onOpenChange(false);
        }}
      />
    </Sheet>
  );
}

/** The visit already on the calendar at a refused time, so the message can name it. */
function occupiedBy(
  queryClient: ReturnType<typeof useQueryClient>,
  staffId: string,
  startsAt: string,
  minutes: number,
  clientId: string,
): { client: string; same: boolean } | null {
  const from = Date.parse(startsAt);
  if (!staffId || !Number.isFinite(from)) return null;
  const to = from + Math.max(minutes, 1) * 60_000;
  for (const [, calendar] of queryClient.getQueriesData<CalendarResponse>({
    queryKey: ["admin", "calendar"],
  }))
    for (const row of calendar?.appointments ?? [])
      if (
        row.staffId === staffId &&
        row.status !== "cancelled" &&
        Date.parse(row.startsAt) < to &&
        Date.parse(row.endsAt) > from
      )
        return { client: row.clientName, same: Boolean(clientId) && row.clientId === clientId };
  return null;
}
