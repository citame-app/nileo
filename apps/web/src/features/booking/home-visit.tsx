import { homeVisitOfferKey, homeVisitQuoteKey } from "@sob/api-client";
import { type AppointmentHomeVisit, postcodeSchema, type Service } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { Radio } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney } from "~/lib/format";

export function useHomeVisitQuote(postcode: string | undefined) {
  return useQuery({
    queryKey: homeVisitQuoteKey(postcode ?? ""),
    queryFn: ({ signal }) => api().homeVisits.quote(postcode ?? "", signal),
    enabled: Boolean(postcode),
    retry: false,
    staleTime: 5 * 60_000,
  });
}

/**
 * Salon or home. Shown only when the salon travels somewhere and every chosen service can be
 * done at home. A covered postcode goes into the booking URL so the times include the trip.
 */
export function PlacePicker({
  services,
  postcode,
  onChange,
}: {
  services: Pick<Service, "homeVisit">[];
  postcode: string | undefined;
  onChange: (postcode: string | undefined) => void;
}) {
  const { t, locale } = useI18n();
  const name = useId();
  const offer = useQuery({
    queryKey: homeVisitOfferKey,
    queryFn: ({ signal }) => api().homeVisits.offer(signal),
    staleTime: 5 * 60_000,
  });
  const [home, setHome] = useState(Boolean(postcode));
  const [draft, setDraft] = useState(postcode ?? "");
  const candidate = postcodeSchema.safeParse(draft).success ? draft.trim() : undefined;
  const quote = useHomeVisitQuote(home ? candidate : undefined);
  const allowed = services.length > 0 && services.every((service) => service.homeVisit);
  const covered = quote.isSuccess ? quote.data.postcode : undefined;
  useEffect(() => {
    if (home && covered && covered !== postcode) onChange(covered);
    if (home && postcode && candidate !== postcode && !covered) onChange(undefined);
  }, [home, covered, candidate, postcode, onChange]);
  if (!offer.data?.available) return null;
  if (!allowed)
    return postcode ? null : <p className="text-sm text-muted">{t("homeVisit.salonOnly")}</p>;
  return (
    <fieldset className="space-y-3 rounded-lg border border-line p-4">
      <legend className="px-1 font-medium">{t("homeVisit.place")}</legend>
      <div className="flex flex-wrap gap-4">
        {(["salon", "home"] as const).map((value) => (
          <label key={value} className="flex min-h-11 items-center gap-2">
            <Radio
              name={name}
              checked={value === "home" ? home : !home}
              onChange={() => {
                setHome(value === "home");
                if (value === "salon") onChange(undefined);
              }}
              className="size-5 accent-accent"
            />
            {t(value === "home" ? "homeVisit.home" : "homeVisit.salon")}
          </label>
        ))}
      </div>
      {home && (
        <div className="space-y-2">
          <TextField
            label={t("homeVisit.postcode")}
            hint={t("homeVisit.postcodeHint")}
            value={draft}
            inputMode="numeric"
            autoComplete="postal-code"
            maxLength={5}
            onChange={(event) => setDraft(event.target.value.replace(/\D/g, ""))}
          />
          <p role="status" className="text-sm text-muted">
            {candidate && quote.isFetching && t("homeVisit.checking")}
            {candidate && quote.isError && (
              <span className="text-warning-fg">{t("homeVisit.notCovered")}</span>
            )}
            {quote.isSuccess &&
              !quote.isFetching &&
              t("homeVisit.quote", {
                zone: quote.data.zoneName,
                fee: formatMoney(quote.data.feeCents, "EUR", locale),
              })}
          </p>
        </div>
      )}
    </fieldset>
  );
}

/** The street address of a home visit and its fee, on the review step. */
export function HomeAddressField({
  postcode,
  value,
  onChange,
  disabled,
}: {
  postcode: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const { t, locale } = useI18n();
  const quote = useHomeVisitQuote(postcode);
  return (
    <section
      aria-label={t("homeVisit.home")}
      className="space-y-3 rounded-lg border border-line p-4"
    >
      <h2 className="font-medium">
        {t("homeVisit.home")} · {postcode}
      </h2>
      <TextField
        label={t("homeVisit.address")}
        hint={t("homeVisit.addressHint")}
        value={value}
        minLength={5}
        maxLength={200}
        required
        disabled={disabled}
        autoComplete="street-address"
        onChange={(event) => onChange(event.target.value)}
      />
      {quote.data && (
        <p className="flex justify-between gap-4 text-sm">
          <span>
            {t("homeVisit.fee")} ({quote.data.zoneName})
            <span className="block text-muted">{t("homeVisit.feeHint")}</span>
          </span>
          <strong>{formatMoney(quote.data.feeCents, "EUR", locale)}</strong>
        </p>
      )}
      {quote.isError && <p role="alert">{t("homeVisit.notCovered")}</p>}
    </section>
  );
}

/** "Home visit: address" with the travel time for the team. */
export function HomeVisitLine({
  visit,
  showTravel = false,
  className = "text-sm text-muted",
}: {
  visit: AppointmentHomeVisit | null | undefined;
  showTravel?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  if (!visit) return null;
  return (
    <p className={className}>
      {t("homeVisit.badge")}: {visit.address}, {visit.postcode}
      {showTravel && visit.travelMinutes > 0 && (
        <span className="block text-sm font-normal text-muted">
          {visit.zoneName} · {t("homeVisit.travel", { minutes: visit.travelMinutes })}
        </span>
      )}
    </p>
  );
}
