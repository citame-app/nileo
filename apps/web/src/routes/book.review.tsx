import { ApiError, NetworkError, ResponseShapeError } from "@sob/api-client";
import { needsFinalPrice } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { useStore } from "@tanstack/react-store";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { buttonClasses } from "~/components/ui/button";
import { ErrorState } from "~/components/ui/states";
import { Textarea } from "~/components/ui/textarea";
import { useToast } from "~/components/ui/toast";
import { InlineAuth } from "~/features/booking/auth-panel";
import { matchesFixedCombinationQuote } from "~/features/booking/fixed-combination";
import { BookingFrame } from "~/features/booking/frame";
import { HomeAddressField, useHomeVisitQuote } from "~/features/booking/home-visit";
import { createBookingIntent } from "~/features/booking/intent";
import { BookingPeakPrice, useBookingPeakPrice } from "~/features/booking/peak-price";
import { PriceTermsConsent, usePriceTerms } from "~/features/booking/price-terms";
import { BookingPromotionReview, useBookingPromotion } from "~/features/booking/promotion";
import { BookingPolicyConsent } from "~/features/booking/protection";
import { acceptedServiceQuotes } from "~/features/booking/quotes";
import { BookingRecoveryGuard } from "~/features/booking/recovery-guard";
import { ReviewCard } from "~/features/booking/review-card";
import {
  canEnterStep,
  parseBookingSearch,
  serializeBookingSearch,
} from "~/features/booking/search";
import { totalPriceLabel } from "~/features/booking/service-price";
import { bookingActions, bookingStore } from "~/features/booking/store";
import { BookingSummary } from "~/features/booking/summary";
import { useBooking } from "~/features/booking/use-booking";
import { VisitReview } from "~/features/booking/visit-review";
import { AttendeePicker } from "~/features/family/family";
import { BookingForms, useBookingForms } from "~/features/intake/booking-forms";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { bootstrapQuery } from "~/server/request";

export const Route = createFileRoute("/book/review")({
  beforeLoad: ({ search }) => {
    const parsed = parseBookingSearch(search);
    if (!canEnterStep(parsed, "review")) {
      throw redirect({
        to:
          parsed.services.length === 0
            ? "/book"
            : parsed.staff
              ? "/book/time"
              : "/book/professional",
        search: serializeBookingSearch(parsed),
        replace: true,
      });
    }
  },
  component: ReviewStep,
});

function ReviewStep() {
  const booking = useBooking();
  return booking.search.staff === "multiple" ? (
    <VisitReview
      key={JSON.stringify({
        services: booking.search.services,
        slot: booking.search.slot,
        staff: booking.search.visitStaff,
        quotes: booking.selectedServices.map((s) => s.quoteHash),
      })}
      booking={booking}
    />
  ) : (
    <SingleReviewStep />
  );
}

function SingleReviewStep() {
  const { t, locale } = useI18n();
  const toast = useToast();
  const booking = useBooking();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { session } = Route.useRouteContext();
  const notes = useStore(bookingStore, (state) => state.notes);
  const homeAddress = useStore(bookingStore, (state) => state.homeAddress);
  const [attendeeId, setAttendeeId] = useState("");
  const authRef = useRef<HTMLElement>(null);
  const { search, selectedServices, totals, salon } = booking;
  const [acceptedTotal, setAcceptedTotal] = useState<number | null>(null);
  const [acceptedVersion, setAcceptedVersion] = useState<number | null>(null);
  const [intent] = useState(() => createBookingIntent());
  const [uncertain, setUncertain] = useState(false);
  const packet = useRef<Parameters<ReturnType<typeof api>["appointments"]["create"]>[0] | null>(
    null,
  );
  const recoveryPending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isClient = session?.user.role === "client";
  const isStaff = session !== null && !isClient;
  const variablePrice = selectedServices.some((s) => s.priceType === "variable");
  const finalPricePending = selectedServices.some((s) => needsFinalPrice(s.priceType));
  const priceTerms = usePriceTerms(selectedServices);
  const quotes = acceptedServiceQuotes(selectedServices);
  const peak = useBookingPeakPrice(
    selectedServices.map((service) => service.id),
    search.slot,
    false,
    search.combinationId,
    search.staff === "any" ? undefined : search.slotStaff,
  );
  const combination = peak.data?.combination;
  const matchesCombination =
    !search.combinationId ||
    matchesFixedCombinationQuote(booking.combination, selectedServices, peak.data);
  const peakReady = peak.isSuccess && !peak.isFetching && matchesCombination;
  const homeQuote = useHomeVisitQuote(search.postcode);
  const homeReady = !search.postcode || (homeQuote.isSuccess && homeAddress.trim().length >= 5);
  const promotion = useBookingPromotion(
    isClient &&
      !search.postcode &&
      peakReady &&
      !finalPricePending &&
      quotes &&
      search.slot &&
      search.slotStaff
      ? {
          staffId: search.slotStaff,
          professionalPreference: search.staff === "any" ? "any" : "specific",
          serviceIds: search.services,
          serviceQuotes: quotes,
          ...(combination ? { combination } : {}),
          startsAt: search.slot,
        }
      : null,
    JSON.stringify([session?.user.id, peak.data?.review, combination?.reviewHash]),
  );
  const surchargeCents =
    peak.data?.services.reduce((sum, item) => sum + item.surchargeCents, 0) ?? 0;
  const reviewTotal = promotion.quote?.newTotalCents ?? totals.priceCents + surchargeCents;
  const [acceptedPromotionHash, setAcceptedPromotionHash] = useState<string | null>(null);

  const policy = useQuery({
    queryKey: ["booking-policy"],
    queryFn: () => api().bookingPolicy.get(),
    refetchInterval: 30000,
  });
  const policyAccepted =
    policy.isSuccess &&
    (!policy.data.enabled ||
      ((!variablePrice || policy.data.depositKind === "fixed") &&
        acceptedVersion === policy.data.version &&
        acceptedTotal === reviewTotal &&
        acceptedPromotionHash === (promotion.payload?.reviewHash ?? null)));

  useEffect(() => {
    bookingActions.restore();
  }, []);

  const intake = useBookingForms({
    serviceIds: search.services,
    enabled: Boolean(isClient),
    subjectKey: session?.user.id ?? "guest",
  });

  const confirm = useMutation({
    mutationFn: () => {
      if (packet.current) return api().appointments.create(packet.current);
      if (!peakReady) throw new Error("Review the current price for this time");
      if (!priceTerms.accepted) throw new Error("Accept the reviewed price terms");
      if (!promotion.ready) throw new Error("Review the current promotion");
      if (!policyAccepted) throw new Error("Review current booking policy");
      if (!intake.ready) throw new Error("Complete the current forms");
      if (!homeReady) throw new Error("Enter the address of the home visit");
      if (!search.slot || !search.slotStaff) throw new Error("incomplete booking");
      const request = {
        ...intake.payload,
        ...(peak.data?.review ? { peakPriceReview: peak.data.review } : {}),
        ...(combination ? { combination } : {}),
        ...(priceTerms.required ? { priceTermsAccepted: true } : {}),
        ...(variablePrice && policy.data?.enabled
          ? { protectionAcceptedDepositCents: policy.data.depositValue }
          : {}),
        ...(promotion.payload ? { promotion: promotion.payload } : {}),
        staffId: search.slotStaff,
        professionalPreference: search.staff === "any" ? ("any" as const) : ("specific" as const),
        serviceIds: search.services,
        serviceQuotes: acceptedServiceQuotes(selectedServices),
        startsAt: search.slot,
        notes: notes.trim() || undefined,
        ...(isClient && attendeeId ? { attendeeId } : {}),
        ...(search.postcode
          ? {
              homeVisit: {
                ...homeQuote.data,
                address: homeAddress.trim(),
                postcode: search.postcode,
              },
            }
          : {}),
        protectionAcceptedTotalCents: acceptedTotal ?? undefined,
        protectionAcceptedVersion: policy.data?.enabled
          ? (acceptedVersion ?? undefined)
          : undefined,
      };
      packet.current = { ...request, id: intent(request) };
      recoveryPending.current = true;
      return api().appointments.create(packet.current);
    },
    onSuccess: (appointment) => {
      packet.current = null;
      recoveryPending.current = false;
      if (!mounted.current) return;
      setUncertain(false);
      bookingActions.recordBooked(appointment);
      void queryClient.invalidateQueries({ queryKey: ["appointments"] });
      void queryClient.invalidateQueries({ queryKey: ["availability"] });
      void navigate({
        to: "/book/confirmed/$appointmentId",
        params: { appointmentId: appointment.id },
      });
    },
    onError: (error) => {
      if (!mounted.current) return;
      const unknown =
        uncertain ||
        error instanceof NetworkError ||
        error instanceof ResponseShapeError ||
        (error instanceof ApiError && error.status >= 500);
      const stalePeakPrice = error instanceof ApiError && error.code === "peak_price_changed";
      setUncertain(unknown && !stalePeakPrice);
      if (unknown && !stalePeakPrice) return;
      packet.current = null;
      recoveryPending.current = false;
      if (error instanceof ApiError && error.code === "online_booking_paused") {
        void queryClient.invalidateQueries({ queryKey: ["salon"] });
        toast.error(t("booking.paused.title"));
        return;
      }
      if (error instanceof ApiError && error.code === "peak_price_changed") {
        setAcceptedVersion(null);
        setAcceptedTotal(null);
        void peak.refetch();
        return;
      }
      if (error instanceof ApiError && error.code === "booking_promotion_changed") {
        promotion.resetReview();
        setAcceptedVersion(null);
        setAcceptedTotal(null);
        setAcceptedPromotionHash(null);
        toast.error(t("bookingPromotion.changed"));
        return;
      }
      if (error instanceof ApiError && error.code === "intake_required") {
        void intake.refresh();
        toast.error(t("intake.changed"));
        return;
      }
      if (error instanceof ApiError && error.code === "booking_intent_conflict") {
        toast.error(t("intake.conflict"));
        return;
      }
      if (
        error instanceof ApiError &&
        (error.code === "version_conflict" || error.code === "not_found")
      ) {
        void queryClient.invalidateQueries({ queryKey: ["services"] });
        void queryClient.invalidateQueries({ queryKey: ["staff"] });
        void queryClient.invalidateQueries({ queryKey: ["availability"] });
        void queryClient.invalidateQueries({ queryKey: ["combinations"] });
        if (search.postcode) void homeQuote.refetch();
        toast.error(t("booking.review.catalogChanged"));
        booking.go(
          "services",
          search.combinationId ? { services: [] } : { services: search.services },
          { replace: true },
        );
        return;
      }
      if (error instanceof ApiError && error.code === "invalid_state") {
        setAcceptedVersion(null);
        setAcceptedTotal(null);
        void policy.refetch();
        void queryClient.invalidateQueries({ queryKey: ["services"] });
      }
      if (
        error instanceof ApiError &&
        (error.code === "slot_taken" || error.code === "slot_unavailable")
      ) {
        // Someone else got there first: keep every other choice, refresh the times, explain.
        if (search.slot) bookingActions.markSlotTaken(search.slot);
        void queryClient.invalidateQueries({ queryKey: ["availability"] });
        booking.go("time", { ...search, slot: undefined, slotStaff: undefined }, { replace: true });
        return;
      }
      if (error instanceof ApiError && error.code === "unauthorized") {
        queryClient.setQueryData(bootstrapQuery.queryKey, (previous) =>
          previous ? { ...previous, session: null } : previous,
        );
        toast.error(t("booking.review.sessionExpired"));
        return;
      }
      toast.error(
        t(
          error instanceof ApiError && error.code === "busy"
            ? "error.busy.body"
            : "booking.review.failed",
        ),
      );
    },
  });

  const intakeSelection = JSON.stringify(intake.payload);
  const clearIntakeError = useEffectEvent(() => {
    if (confirm.error instanceof ApiError && confirm.error.code === "intake_required")
      confirm.reset();
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: form changes invalidate the earlier validation result.
  useEffect(() => {
    clearIntakeError();
  }, [intakeSelection]);

  // Signing in from this page (code, password) continues straight into the booking when
  // nothing else is left to review: the person pressed "Confirmar" to get here.
  const confirmAfterSignIn = useRef(0);
  const readyToConfirm =
    isClient &&
    peakReady &&
    policyAccepted &&
    intake.ready &&
    promotion.ready &&
    priceTerms.accepted &&
    homeReady;
  const autoConfirm = useEffectEvent(() => {
    if (Date.now() > confirmAfterSignIn.current || confirm.isPending || confirm.isSuccess) return;
    confirmAfterSignIn.current = 0;
    confirm.mutate();
  });
  useEffect(() => {
    if (readyToConfirm) autoConfirm();
  }, [readyToConfirm]);

  function onCta() {
    if (!session) {
      authRef.current?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      authRef.current?.focus();
      return;
    }
    if (
      uncertain ||
      (peakReady &&
        policyAccepted &&
        intake.ready &&
        promotion.ready &&
        priceTerms.accepted &&
        homeReady)
    )
      confirm.mutate();
  }

  return (
    <BookingFrame
      teamAccount={booking.teamAccount}
      combinationUnavailable={booking.combinationUnavailable}
      combinationLoad={booking.combinationLoad}
      step="review"
      search={search}
      title={t("booking.review.title")}
      lead={t("booking.review.lead")}
      summary={
        <BookingSummary
          services={selectedServices}
          combinationName={booking.combination?.name}
          revealHiddenPrices
          totals={{ ...totals, priceCents: reviewTotal + (homeQuote.data?.feeCents ?? 0) }}
          staffName={booking.staffName}
          slot={search.slot ? { startsAt: search.slot } : undefined}
          timeZone={salon.timezone}
          ctaLabel={session ? t("booking.cta.confirm") : t("booking.cta.signInToConfirm")}
          ctaLoading={confirm.isPending}
          ctaDisabled={
            isStaff ||
            (!uncertain &&
              (!peakReady ||
                !policyAccepted ||
                !intake.ready ||
                !promotion.ready ||
                !priceTerms.accepted ||
                !homeReady))
          }
          onCta={onCta}
        />
      }
    >
      <div className="space-y-6">
        <ReviewCard
          services={selectedServices}
          search={search}
          staffName={booking.staffName}
          timeZone={salon.timezone}
          durationMinutes={totals.durationMinutes}
          total={
            totals.currency
              ? totalPriceLabel(
                  t,
                  locale,
                  selectedServices,
                  reviewTotal + (homeQuote.data?.feeCents ?? 0),
                  totals.currency,
                  true,
                )
              : null
          }
        />
        {!session && (
          <InlineAuth
            ref={authRef}
            onSignedIn={() => {
              confirmAfterSignIn.current = Date.now() + 8000;
            }}
          />
        )}
        <BookingRecoveryGuard pending={recoveryPending} />
        {selectedServices.some((s) => s.clientInstructions) && (
          <section
            aria-label={t("services.instructions")}
            className="space-y-3 rounded-lg border border-line p-4"
          >
            <h2 className="font-medium">{t("services.instructions")}</h2>
            {selectedServices
              .filter((s) => s.clientInstructions)
              .map((s) => (
                <div key={s.id}>
                  <h3 className="text-sm font-semibold wrap-anywhere">{s.name}</h3>
                  <p className="whitespace-pre-wrap text-sm text-muted">{s.clientInstructions}</p>
                </div>
              ))}
          </section>
        )}
        {uncertain && (
          <div className="space-y-3">
            <p role="alert">{t("bookingPromotion.uncertain")}</p>
            <Link
              to="/account"
              className={buttonClasses({ variant: "secondary" })}
              onClick={() => {
                recoveryPending.current = false;
              }}
            >
              {t("bookingPromotion.checkAppointments")}
            </Link>
          </div>
        )}
        {confirm.error instanceof ApiError &&
          confirm.error.code === "booking_promotion_changed" &&
          !promotion.quote && <p role="alert">{t("bookingPromotion.changed")}</p>}
        <fieldset disabled={confirm.isPending || uncertain} className="min-w-0">
          <BookingForms state={intake} />
        </fieldset>
        {confirm.error instanceof ApiError && confirm.error.code === "peak_price_changed" && (
          <p role="alert">{t("bookingPeak.changed")}</p>
        )}
        {peak.isSuccess && !peak.isFetching && !matchesCombination && (
          <div className="space-y-3 rounded-lg border border-line p-4">
            <p role="alert">{t("combinations.priceChanged")}</p>
            <Link
              to="/book"
              search={{}}
              className={buttonClasses({ variant: "secondary" })}
              onClick={() => void queryClient.invalidateQueries({ queryKey: ["combinations"] })}
            >
              {t("booking.professional.none.back")}
            </Link>
          </div>
        )}
        {(matchesCombination || peak.isError) && (
          <BookingPeakPrice quote={peak} currency={selectedServices[0]?.currency ?? "EUR"} />
        )}
        <PriceTermsConsent state={priceTerms} disabled={confirm.isPending || uncertain} />
        {isClient && finalPricePending && (
          <p className="text-sm text-muted">{t("services.price.promotionLater")}</p>
        )}
        {isClient && !finalPricePending && (
          <BookingPromotionReview
            state={promotion}
            services={selectedServices}
            disabled={confirm.isPending || uncertain}
          />
        )}
        {policy.isError && (
          <ErrorState error={policy.error} onRetry={() => void policy.refetch()} />
        )}
        {policy.data && (
          <fieldset disabled={confirm.isPending || uncertain} className="min-w-0">
            <BookingPolicyConsent
              policy={policy.data}
              variablePrice={variablePrice}
              totalCents={reviewTotal}
              acceptedVersion={
                acceptedTotal === reviewTotal &&
                acceptedPromotionHash === (promotion.payload?.reviewHash ?? null)
                  ? acceptedVersion
                  : null
              }
              onAccept={(version) => {
                setAcceptedVersion(version);
                setAcceptedTotal(reviewTotal);
                setAcceptedPromotionHash(promotion.payload?.reviewHash ?? null);
              }}
            />
          </fieldset>
        )}
        {confirm.isError &&
          !(
            confirm.error instanceof ApiError &&
            (confirm.error.code === "unauthorized" ||
              ["booking_promotion_changed", "peak_price_changed"].includes(confirm.error.code))
          ) && <ErrorState error={confirm.error} onRetry={() => confirm.mutate()} />}

        {isStaff && (
          <div
            role="note"
            className="rounded-xl border border-line bg-warning-soft p-5 text-warning-fg"
          >
            <p className="font-display text-lg font-semibold">{t("booking.review.staff.title")}</p>
            <p className="mt-1">{t("booking.review.staff.body")}</p>
            <Link
              to="/admin/calendar"
              className={`${buttonClasses({ variant: "secondary" })} mt-4`}
            >
              {t("booking.review.staff.link")}
            </Link>
          </div>
        )}

        {search.postcode && (
          <HomeAddressField
            postcode={search.postcode}
            value={homeAddress}
            onChange={bookingActions.setHomeAddress}
            disabled={confirm.isPending || uncertain}
          />
        )}

        {isClient && (
          <AttendeePicker
            scope="own"
            value={attendeeId}
            onChange={setAttendeeId}
            disabled={confirm.isPending || uncertain}
          />
        )}

        <div>
          <label htmlFor="booking-notes" className="mb-1.5 block text-sm font-medium">
            {t("booking.review.notes")}
          </label>
          <Textarea
            id="booking-notes"
            disabled={confirm.isPending || uncertain}
            rows={3}
            maxLength={500}
            value={notes}
            onChange={(event) => bookingActions.setNotes(event.target.value)}
            aria-describedby="booking-notes-hint"
          />
          <p id="booking-notes-hint" className="mt-1.5 text-sm text-muted">
            {t("booking.review.notesHint")}
          </p>
        </div>
      </div>
    </BookingFrame>
  );
}
