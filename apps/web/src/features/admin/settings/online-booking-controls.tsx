import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { adminSettingsQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";

interface Draft {
  onlineApprovalRequired: boolean;
  onlineApprovalExpiryHours: string;
  avoidBookingGaps: boolean;
  clientRescheduleMinHours: string;
}

/** Empty means "no limit"; otherwise a whole number of hours between `min` and `max`. */
export function parseOptionalHours(value: string, max: number): number | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const hours = Number(trimmed);
  return hours >= 1 && hours <= max ? hours : undefined;
}

/**
 * "Confirmar manualmente las reservas online" (with an optional expiry), "Evitar huecos entre
 * citas" and the minimum notice for clients to reschedule online.
 */
export function OnlineBookingControls() {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const query = useQuery(adminSettingsQuery);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [invalid, setInvalid] = useState<Partial<Record<keyof Draft, boolean>>>({});
  const save = useMutation({
    mutationFn: (changes: Record<string, unknown>) => api().admin.settings.update(changes),
    onSuccess: (result) => {
      client.setQueryData(adminSettingsQuery.queryKey, result);
      void client.invalidateQueries({ queryKey: ["salon"] });
      void client.invalidateQueries({ queryKey: ["availability"] });
      setDraft(null);
      toast.success(t("bookingControls.settings.saved"));
    },
  });
  if (query.isPending) return <Skeleton className="h-40" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const saved = query.data;
  const value: Draft = draft ?? {
    onlineApprovalRequired: saved.onlineApprovalRequired ?? false,
    onlineApprovalExpiryHours: saved.onlineApprovalExpiryHours?.toString() ?? "",
    avoidBookingGaps: saved.avoidBookingGaps ?? false,
    clientRescheduleMinHours: saved.clientRescheduleMinHours?.toString() ?? "",
  };
  const set = <K extends keyof Draft>(key: K, next: Draft[K]) => {
    setDraft({ ...value, [key]: next });
    setInvalid(({ [key]: _cleared, ...rest }) => rest);
  };
  function submit() {
    const expiry = parseOptionalHours(value.onlineApprovalExpiryHours, 168);
    const reschedule = parseOptionalHours(value.clientRescheduleMinHours, 720);
    const errors = {
      ...(expiry === undefined ? { onlineApprovalExpiryHours: true } : {}),
      ...(reschedule === undefined ? { clientRescheduleMinHours: true } : {}),
    };
    setInvalid(errors);
    if (Object.keys(errors).length) return;
    save.mutate({
      onlineApprovalRequired: value.onlineApprovalRequired,
      onlineApprovalExpiryHours: expiry,
      avoidBookingGaps: value.avoidBookingGaps,
      clientRescheduleMinHours: reschedule,
    });
  }
  const toggle = (
    key: "onlineApprovalRequired" | "avoidBookingGaps",
    label: string,
    hint: string,
  ) => (
    <label className="flex min-h-11 items-start gap-3">
      <Checkbox
        role="switch"
        {...{ switch: "" }}
        checked={value[key]}
        aria-checked={value[key]}
        onChange={(event) => set(key, event.currentTarget.checked)}
        aria-describedby={`${key}-hint`}
        className="mt-1 size-5 shrink-0 accent-accent"
      />
      <span>
        <span className="block font-medium">{label}</span>
        <span id={`${key}-hint`} className="block text-sm text-muted">
          {hint}
        </span>
      </span>
    </label>
  );
  return (
    <form
      aria-labelledby="online-booking-controls"
      className="mt-10 max-w-2xl space-y-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <h2 id="online-booking-controls" className="text-heading">
        {t("bookingControls.settings.title")}
      </h2>
      <p className="text-sm text-muted">{t("bookingControls.settings.lead")}</p>
      {toggle(
        "onlineApprovalRequired",
        t("bookingControls.settings.approval"),
        t("bookingControls.settings.approvalHint"),
      )}
      {value.onlineApprovalRequired && (
        <TextField
          label={t("bookingControls.settings.expiry")}
          inputMode="numeric"
          value={value.onlineApprovalExpiryHours}
          onChange={(event) => set("onlineApprovalExpiryHours", event.target.value)}
          hint={t("bookingControls.settings.expiryHint")}
          error={
            invalid.onlineApprovalExpiryHours
              ? t("bookingControls.settings.invalidHours")
              : undefined
          }
        />
      )}
      {toggle(
        "avoidBookingGaps",
        t("bookingControls.settings.gaps"),
        t("bookingControls.settings.gapsHint"),
      )}
      <TextField
        label={t("bookingControls.settings.reschedule")}
        inputMode="numeric"
        value={value.clientRescheduleMinHours}
        onChange={(event) => set("clientRescheduleMinHours", event.target.value)}
        hint={t("bookingControls.settings.rescheduleHint")}
        error={
          invalid.clientRescheduleMinHours ? t("bookingControls.settings.invalidHours") : undefined
        }
      />
      {save.isError && <ErrorState error={save.error} />}
      <Button type="submit" disabled={!draft || !online} loading={save.isPending}>
        {t("settings.save")}
      </Button>
    </form>
  );
}
