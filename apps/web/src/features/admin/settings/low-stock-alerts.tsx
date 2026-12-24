import { lowStockAlertsKey } from "@sob/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Checkbox } from "~/components/ui/checkbox";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

/** Salon-wide switch for the low-stock digest emailed to the owner and managers. */
export function LowStockAlertsPanel() {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: lowStockAlertsKey,
    queryFn: ({ signal }) => api().inventory.lowStockAlerts(signal),
  });
  const save = useMutation({
    mutationFn: (enabled: boolean) => api().inventory.setLowStockAlerts({ enabled }),
    onSuccess: (data) => {
      client.setQueryData(lowStockAlertsKey, data);
      toast.success(t(data.enabled ? "inventory.alerts.on" : "inventory.alerts.off"));
    },
  });
  if (query.isPending) return <Skeleton className="h-32" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const { enabled, canManage } = query.data;
  return (
    <section aria-labelledby="low-stock-alerts" className="max-w-2xl space-y-4">
      <h2 id="low-stock-alerts" className="text-heading">
        {t("inventory.alerts.title")}
      </h2>
      <p className="text-sm text-muted">{t("inventory.alerts.lead")}</p>
      {!canManage && <p className="text-sm text-muted">{t("inventory.alerts.readOnly")}</p>}
      <label className="flex min-h-11 items-start gap-3">
        <Checkbox
          role="switch"
          {...{ switch: "" }}
          checked={enabled}
          aria-checked={enabled}
          disabled={!canManage || !online || save.isPending}
          onChange={(event) => save.mutate(event.currentTarget.checked)}
          aria-describedby="low-stock-alerts-hint"
          className="mt-1 size-5 shrink-0 accent-accent"
        />
        <span>
          <span className="block font-medium">{t("inventory.alerts.enabled")}</span>
          <span id="low-stock-alerts-hint" className="block text-sm text-muted">
            {t("inventory.alerts.hint")}
          </span>
        </span>
      </label>
      {save.isError && <ErrorState error={save.error} />}
    </section>
  );
}
