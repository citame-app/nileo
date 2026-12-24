import { serviceUsageKey } from "@sob/api-client";
import { type ServiceUsage, serviceUsageQuantitySchema } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { UnsavedGuard } from "../unsaved-guard";
import { useDebounced } from "../use-debounced";
import { unitName } from "./product-insights";

const MAX_PRODUCTS = 20;
type Line = { productId: string; name: string; unitLabel: string; quantity: string };

/** Which products each service uses up, taken from stock when an appointment is completed. */
export function InventoryUsage({
  canWrite,
  onEditingChange,
}: {
  canWrite: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const { t } = useI18n();
  const query = useQuery({
    queryKey: serviceUsageKey,
    queryFn: ({ signal }) => api().inventory.serviceUsage(signal),
  });
  const [selected, setSelected] = useState("");
  const [dirty, setDirty] = useState(false);
  useEffect(() => onEditingChange(dirty), [dirty, onEditingChange]);
  if (query.isPending) return <Skeleton className="h-40" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const configured = query.data.services.filter((row) => row.products.length > 0);
  const editable = canWrite && query.data.canManage;
  const service = query.data.services.find((row) => row.serviceId === selected);
  return (
    <section aria-labelledby="service-usage" className="space-y-5">
      <h2 id="service-usage" className="text-heading">
        {t("inventory.usage.title")}
      </h2>
      <p className="max-w-prose text-sm text-muted">{t("inventory.usage.lead")}</p>
      {editable && (
        <SelectField
          label={t("inventory.usage.service")}
          value={selected}
          disabled={dirty}
          options={[
            { value: "", label: t("inventory.usage.chooseService") },
            ...query.data.services.map((row) => ({ value: row.serviceId, label: row.serviceName })),
          ]}
          onChange={setSelected}
        />
      )}
      {service && (
        <UsageEditor
          key={service.serviceId}
          service={service}
          onDirtyChange={setDirty}
          onClose={() => {
            setDirty(false);
            setSelected("");
          }}
        />
      )}
      {configured.length === 0 ? (
        <p className="text-muted">{t("inventory.usage.empty")}</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {configured.map((row) => (
            <li
              key={row.serviceId}
              className="flex flex-wrap items-start justify-between gap-3 p-4"
            >
              <div>
                <p className="font-medium">{row.serviceName}</p>
                <p className="text-sm text-muted">
                  {row.products
                    .map((item) =>
                      t("inventory.usage.amount", {
                        name: item.name,
                        quantity: item.quantity.replace(".", ","),
                        unit: unitName(t, item.unitLabel),
                      }),
                    )
                    .join(" · ")}
                </p>
              </div>
              {editable && (
                <Button variant="ghost" disabled={dirty} onClick={() => setSelected(row.serviceId)}>
                  {t("inventory.usage.edit")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function UsageEditor({
  service,
  onDirtyChange,
  onClose,
}: {
  service: ServiceUsage;
  onDirtyChange: (dirty: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  // The editor is keyed by service, so the saved lines are read once when it opens.
  const [initial] = useState<Line[]>(() =>
    service.products.map(({ active: _, ...item }) => ({
      ...item,
      quantity: item.quantity.replace(".", ","),
    })),
  );
  const [lines, setLines] = useState<Line[]>(initial);
  const [search, setSearch] = useState("");
  const term = useDebounced(search.trim());
  const dirty = useMemo(() => JSON.stringify(lines) !== JSON.stringify(initial), [lines, initial]);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const found = useQuery({
    queryKey: ["inventory", "usage-search", term],
    queryFn: ({ signal }) =>
      api().inventory.list({ search: term, active: "active", pageSize: 8 }, signal),
    enabled: term.length > 1,
    staleTime: 30_000,
  });
  const valid = lines.every((line) => serviceUsageQuantitySchema.safeParse(line.quantity).success);
  const save = useMutation({
    mutationFn: () =>
      api().inventory.setServiceUsage(service.serviceId, {
        products: lines.map((line) => ({ productId: line.productId, quantity: line.quantity })),
      }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: serviceUsageKey });
      toast.success(t("inventory.usage.saved"));
      onClose();
    },
  });
  const busy = save.isPending;
  return (
    <form
      className="space-y-4 rounded-xl border border-line bg-surface p-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) save.mutate();
      }}
    >
      <UnsavedGuard dirty={dirty || busy} />
      <p className="font-medium">{service.serviceName}</p>
      {lines.length === 0 && <p className="text-sm text-muted">{t("inventory.usage.none")}</p>}
      <ul className="space-y-3">
        {lines.map((line, index) => (
          <li key={line.productId} className="flex flex-wrap items-end gap-3">
            <TextField
              className="w-40"
              label={t("inventory.usage.quantity", {
                name: line.name,
                unit: unitName(t, line.unitLabel),
              })}
              inputMode="decimal"
              value={line.quantity}
              disabled={busy}
              error={
                serviceUsageQuantitySchema.safeParse(line.quantity).success
                  ? undefined
                  : t("inventory.usage.invalid")
              }
              onChange={(event) =>
                setLines((current) =>
                  current.map((row, at) =>
                    at === index ? { ...row, quantity: event.target.value } : row,
                  ),
                )
              }
            />
            <Button
              variant="ghost"
              disabled={busy}
              aria-label={t("inventory.usage.remove", { name: line.name })}
              onClick={() => setLines((current) => current.filter((_, at) => at !== index))}
            >
              {t("inventory.usage.removeShort")}
            </Button>
          </li>
        ))}
      </ul>
      {lines.length < MAX_PRODUCTS && (
        <div className="space-y-2">
          <TextField
            label={t("inventory.usage.add")}
            type="search"
            value={search}
            disabled={busy}
            onChange={(event) => setSearch(event.target.value)}
          />
          {found.data && (
            <ul className="flex flex-wrap gap-2">
              {found.data.products
                .filter((item) => !lines.some((line) => line.productId === item.id))
                .map((item) => (
                  <li key={item.id}>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setLines((current) => [
                          ...current,
                          {
                            productId: item.id,
                            name: item.name,
                            unitLabel: item.unitLabel,
                            quantity: "1",
                          },
                        ]);
                        setSearch("");
                      }}
                    >
                      {t("inventory.usage.pick", { name: item.name })}
                    </Button>
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}
      <p className="text-sm text-muted">{t("inventory.usage.hint")}</p>
      {save.isError && <ErrorState error={save.error} />}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" loading={busy} disabled={!online || busy || !valid || !dirty}>
          {t("inventory.usage.save")}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onClose}>
          {t("admin.cancel")}
        </Button>
      </div>
    </form>
  );
}
