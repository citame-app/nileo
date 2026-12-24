import { chainShipmentsKey } from "@sob/api-client";
import { CHAIN_SHIPMENT_MAX_LINES, type ChainShipment } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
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

type Line = { productId: string; name: string; unitLabel: string; free: number; quantity: string };

export const useChainShipments = (enabled = true) =>
  useQuery({
    queryKey: chainShipmentsKey,
    queryFn: ({ signal }) => api().chain.shipments(signal),
    enabled,
    staleTime: 60_000,
    retry: false,
  });

/** Stock sent to the other centres of the chain, and the form to send more. */
export function InventoryShipments({
  canWrite,
  onEditingChange,
}: {
  canWrite: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const query = useChainShipments();
  const client = useQueryClient();
  const toast = useToast();
  const cancel = useMutation({
    mutationFn: (id: string) => api().chain.cancelShipment(id),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: chainShipmentsKey }),
        client.invalidateQueries({ queryKey: ["inventory"] }),
      ]);
      toast.success(t("chain.shipments.cancelled"));
    },
    onError: () => void client.invalidateQueries({ queryKey: chainShipmentsKey }),
  });
  if (query.isPending) return <Skeleton className="h-40" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const { shipments, centres } = query.data;
  const editable = canWrite && query.data.canManage;
  const problem = (code: string) => {
    const [kind, detail] = code.split(/:(.*)/s);
    if (kind === "unknown_products")
      return t("chain.shipments.error.unknown", { list: detail ?? "" });
    if (
      kind === "retrying" ||
      kind === "refused" ||
      kind === "left_chain" ||
      kind === "unreachable"
    )
      return t(`chain.shipments.error.${kind}`);
    return t("chain.shipments.error.invalid");
  };
  const when = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
      new Date(value),
    );
  return (
    <section aria-labelledby="chain-shipments" className="space-y-5">
      <h2 id="chain-shipments" className="text-heading">
        {t("chain.shipments.title")}
      </h2>
      <p className="max-w-prose text-sm text-muted">{t("chain.shipments.lead")}</p>
      {editable &&
        (centres.length > 0 ? (
          <ShipmentForm centres={centres} onEditingChange={onEditingChange} />
        ) : (
          <p className="text-sm text-muted">{t("chain.shipments.noCentre")}</p>
        ))}
      {cancel.isError && <ErrorState error={cancel.error} />}
      {shipments.length === 0 ? (
        <p className="text-muted">{t("chain.shipments.none")}</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {shipments.map((shipment) => (
            <li key={shipment.id} className="flex flex-wrap items-start justify-between gap-3 p-4">
              <div className="min-w-0 space-y-1">
                <p className="font-medium">
                  {t("chain.shipments.to", { name: shipment.centreName })} ·{" "}
                  <span className={statusClass(shipment)}>
                    {t(`chain.shipments.status.${shipment.status}`)}
                  </span>
                </p>
                <p className="text-sm text-muted">
                  {when(shipment.createdAt)} ·{" "}
                  {shipment.lines.map((line) => `${line.quantity} × ${line.name}`).join(" · ")}
                </p>
                {shipment.note && <p className="text-sm text-muted">{shipment.note}</p>}
                {shipment.lastError &&
                  shipment.status !== "delivered" &&
                  shipment.status !== "cancelled" && (
                    <p className="text-sm text-danger-fg">{problem(shipment.lastError)}</p>
                  )}
              </div>
              {editable && (shipment.status === "failed" || shipment.status === "pending") && (
                <Button
                  variant="ghost"
                  disabled={cancel.isPending}
                  aria-label={t("chain.shipments.cancel", { name: shipment.centreName })}
                  onClick={() => cancel.mutate(shipment.id)}
                >
                  {t("chain.shipments.cancelShort")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const statusClass = (shipment: ChainShipment) =>
  shipment.status === "failed"
    ? "text-danger-fg"
    : shipment.status === "delivered"
      ? "text-success-fg"
      : "text-muted";

function ShipmentForm({
  centres,
  onEditingChange,
}: {
  centres: { id: string; name: string }[];
  onEditingChange: (editing: boolean) => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const [centreId, setCentreId] = useState(centres[0]?.id ?? "");
  const [lines, setLines] = useState<Line[]>([]);
  const [note, setNote] = useState("");
  const [search, setSearch] = useState("");
  const [key, setKey] = useState(() => crypto.randomUUID());
  const term = useDebounced(search.trim());
  const dirty = lines.length > 0;
  useEffect(() => onEditingChange(dirty), [dirty, onEditingChange]);
  const found = useQuery({
    queryKey: ["inventory", "shipment-search", term],
    queryFn: ({ signal }) =>
      api().inventory.list({ search: term, active: "active", pageSize: 8 }, signal),
    enabled: term.length > 1,
    staleTime: 30_000,
  });
  const amount = (line: Line) => (/^\d{1,6}$/.test(line.quantity) ? Number(line.quantity) : 0);
  const valid =
    Boolean(centreId) &&
    lines.length > 0 &&
    lines.every((line) => amount(line) >= 1 && amount(line) <= line.free);
  const send = useMutation({
    mutationFn: () =>
      api().chain.sendShipment({
        centreId,
        lines: lines.map((line) => ({ productId: line.productId, quantity: amount(line) })),
        note: note.trim() || null,
        idempotencyKey: key,
      }),
    onSuccess: async (shipment) => {
      setLines([]);
      setNote("");
      setKey(crypto.randomUUID());
      await Promise.all([
        client.invalidateQueries({ queryKey: chainShipmentsKey }),
        client.invalidateQueries({ queryKey: ["inventory"] }),
      ]);
      if (shipment.status === "delivered") toast.success(t("chain.shipments.delivered"));
      else toast.success(t("chain.shipments.queued"));
    },
  });
  const busy = send.isPending;
  return (
    <form
      className="space-y-4 rounded-xl border border-line bg-surface p-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !busy) send.mutate();
      }}
    >
      <UnsavedGuard dirty={dirty || busy} />
      <h3 className="font-medium">{t("chain.shipments.new")}</h3>
      <SelectField
        label={t("chain.shipments.centre")}
        value={centreId}
        disabled={busy}
        options={centres.map((centre) => ({ value: centre.id, label: centre.name }))}
        onChange={setCentreId}
      />
      <ul className="space-y-3">
        {lines.map((line, index) => (
          <li key={line.productId} className="flex flex-wrap items-end gap-3">
            <TextField
              className="w-44"
              label={t("chain.shipments.quantity", {
                name: line.name,
                unit: unitName(t, line.unitLabel),
              })}
              hint={t("chain.shipments.free", { count: line.free })}
              inputMode="numeric"
              value={line.quantity}
              disabled={busy}
              error={
                amount(line) >= 1 && amount(line) <= line.free
                  ? undefined
                  : t("chain.shipments.invalid", { count: line.free })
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
      {lines.length < CHAIN_SHIPMENT_MAX_LINES && (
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
                .filter(
                  (item) => item.available > 0 && !lines.some((line) => line.productId === item.id),
                )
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
                            free: item.available,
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
      <TextField
        label={t("chain.shipments.note")}
        value={note}
        maxLength={300}
        disabled={busy}
        onChange={(event) => setNote(event.target.value)}
      />
      {send.isError && <ErrorState error={send.error} />}
      <Button type="submit" loading={busy} disabled={!online || busy || !valid}>
        {t("chain.shipments.send")}
      </Button>
    </form>
  );
}
