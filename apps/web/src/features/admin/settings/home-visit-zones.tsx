import { homeVisitOfferKey, homeVisitZonesKey } from "@sob/api-client";
import type { HomeVisitZone, HomeVisitZones, UpsertHomeVisitZone } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney } from "~/lib/format";
import { centsInput, inputCents } from "../commerce/money";

/** Travel zones by postcode, each with its fee and travel time. */
export function HomeVisitZonesPanel() {
  const { t, locale } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const [editing, setEditing] = useState<HomeVisitZone | "new" | null>(null);
  const list = useQuery({
    queryKey: homeVisitZonesKey,
    queryFn: ({ signal }) => api().homeVisits.zones(signal),
  });
  const changed = (data: HomeVisitZones) => {
    client.setQueryData(homeVisitZonesKey, data);
    void client.invalidateQueries({ queryKey: homeVisitOfferKey });
    void client.invalidateQueries({ queryKey: ["home-visits", "quote"] });
  };
  const remove = useMutation({
    mutationFn: (id: string) => api().homeVisits.deleteZone(id),
    onSuccess: (data) => {
      changed(data);
      toast.success(t("homeVisit.zones.removed"));
    },
  });
  if (list.isPending) return <Skeleton className="h-48" />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const { zones, canManage } = list.data;
  return (
    <section aria-labelledby="home-visit-zones" className="max-w-2xl space-y-4">
      <h2 id="home-visit-zones" className="text-heading">
        {t("homeVisit.zones.title")}
      </h2>
      <p className="text-sm text-muted">{t("homeVisit.zones.lead")}</p>
      {!canManage && <p className="text-sm text-muted">{t("homeVisit.zones.readOnly")}</p>}
      {zones.length === 0 && <p className="text-muted">{t("homeVisit.zones.empty")}</p>}
      <ul className="divide-y divide-line rounded-xl border border-line bg-surface empty:hidden">
        {zones.map((zone) =>
          editing !== "new" && editing?.id === zone.id ? (
            <li key={zone.id} className="p-3">
              <ZoneForm
                zone={zone}
                onDone={(data) => {
                  setEditing(null);
                  if (data) changed(data);
                }}
              />
            </li>
          ) : (
            <li key={zone.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
              <div className="min-w-0">
                <p className="font-medium">
                  {zone.name}
                  {!zone.active && (
                    <span className="ml-2 text-sm text-muted">
                      ({t("homeVisit.zones.inactive")})
                    </span>
                  )}
                </p>
                <p className="break-words text-sm text-muted">
                  {t("homeVisit.zones.summary", {
                    fee: formatMoney(zone.feeCents, "EUR", locale),
                    minutes: zone.travelMinutes,
                    codes: zone.postcodes.join(", "),
                  })}
                </p>
              </div>
              {canManage && (
                <div className="flex gap-2">
                  <Button variant="ghost" onClick={() => setEditing(zone)}>
                    {t("homeVisit.zones.edit")}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={!online || remove.isPending}
                    onClick={() => remove.mutate(zone.id)}
                  >
                    {t("homeVisit.zones.remove")}
                  </Button>
                </div>
              )}
            </li>
          ),
        )}
      </ul>
      {remove.isError && <ErrorState error={remove.error} />}
      {canManage &&
        (editing === "new" ? (
          <ZoneForm
            onDone={(data) => {
              setEditing(null);
              if (data) changed(data);
            }}
          />
        ) : (
          <Button variant="secondary" onClick={() => setEditing("new")}>
            {t("homeVisit.zones.add")}
          </Button>
        ))}
    </section>
  );
}

function ZoneForm({
  zone,
  onDone,
}: {
  zone?: HomeVisitZone;
  onDone: (data?: HomeVisitZones) => void;
}) {
  const { t, locale } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const [name, setName] = useState(zone?.name ?? "");
  const [codes, setCodes] = useState(zone?.postcodes.join(", ") ?? "");
  const [fee, setFee] = useState(zone ? centsInput(zone.feeCents, locale) : "");
  const [travel, setTravel] = useState(zone ? String(zone.travelMinutes) : "30");
  const [active, setActive] = useState(zone?.active ?? true);
  const postcodes = codes
    .split(/[\s,;]+/)
    .map((code) => code.trim())
    .filter(Boolean);
  const codesValid = postcodes.length > 0 && postcodes.every((code) => /^\d{2,5}$/.test(code));
  const feeCents = fee.trim() === "" ? 0 : inputCents(fee);
  const minutes = Number(travel);
  const ready =
    name.trim().length > 0 &&
    codesValid &&
    feeCents !== null &&
    feeCents >= 0 &&
    feeCents <= 100_000 &&
    Number.isInteger(minutes) &&
    minutes >= 0 &&
    minutes <= 180;
  const save = useMutation({
    mutationFn: () => {
      const input: UpsertHomeVisitZone = {
        name: name.trim(),
        postcodes,
        feeCents: feeCents ?? 0,
        travelMinutes: minutes,
        active,
        ...(zone ? { sortOrder: zone.sortOrder } : {}),
      };
      return zone
        ? api().homeVisits.updateZone(zone.id, input)
        : api().homeVisits.createZone(input);
    },
    onSuccess: (data) => {
      toast.success(t("homeVisit.zones.saved"));
      onDone(data);
    },
  });
  return (
    <form
      className="space-y-3 rounded-xl border border-line p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) save.mutate();
      }}
    >
      <TextField
        label={t("homeVisit.zones.name")}
        value={name}
        maxLength={80}
        onChange={(event) => setName(event.target.value)}
      />
      <TextField
        label={t("homeVisit.zones.postcodes")}
        hint={t("homeVisit.zones.postcodesHint")}
        value={codes}
        inputMode="numeric"
        error={codes.trim() && !codesValid ? t("homeVisit.zones.invalidCodes") : undefined}
        onChange={(event) => setCodes(event.target.value)}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField
          label={t("homeVisit.zones.fee")}
          value={fee}
          inputMode="decimal"
          onChange={(event) => setFee(event.target.value)}
        />
        <TextField
          label={t("homeVisit.zones.travel")}
          value={travel}
          type="number"
          min={0}
          max={180}
          onChange={(event) => setTravel(event.target.value)}
        />
      </div>
      <label className="flex min-h-11 items-center gap-3">
        <Checkbox
          checked={active}
          onChange={(event) => setActive(event.currentTarget.checked)}
          className="size-5 accent-accent"
        />
        {t("homeVisit.zones.active")}
      </label>
      {save.isError && <ErrorState error={save.error} />}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!online || !ready || save.isPending}>
          {t("homeVisit.zones.save")}
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone()}>
          {t("homeVisit.zones.cancel")}
        </Button>
      </div>
    </form>
  );
}
