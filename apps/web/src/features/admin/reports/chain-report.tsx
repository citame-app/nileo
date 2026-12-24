import { chainCentresKey, chainKey, chainOverviewKey, chainSettlementKey } from "@sob/api-client";
import {
  CHAIN_MAX_CENTRES,
  type ChainCentre,
  type ChainOverviewRow,
  type ChainSignIn,
  chainCentreInputSchema,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateWithYear, formatMoney } from "~/lib/format";
import { formatRate } from "./logic";
import { rangeError } from "./range";

type Range = { from: string; to: string };

/** This centre and the linked centres of the chain, for the same dates. Owner only. */
export function ChainReport({
  range,
  onRangeChange,
  hideRange = false,
}: {
  range: Range;
  onRangeChange: (range: Range) => void;
  /** The Reports page's shared filter bar sets the period. */
  hideRange?: boolean;
}) {
  const { t, locale } = useI18n();
  const problem = rangeError(range);
  const overview = useQuery({
    queryKey: chainOverviewKey(range.from, range.to),
    queryFn: ({ signal }) => api().chain.overview(range, signal),
    enabled: problem === null,
    staleTime: 60_000,
  });
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const data = overview.data;
  return (
    <section aria-labelledby="chain-title" className="space-y-6">
      <div className="space-y-2">
        <h2 id="chain-title" className="text-heading">
          {t("chain.title")}
        </h2>
        <p className="max-w-prose text-sm text-muted">{t("chain.lead")}</p>
      </div>
      <div hidden={hideRange} className="flex flex-wrap items-end gap-3">
        <TextField
          label={t("reports.from")}
          type="date"
          value={range.from}
          onChange={(event) => onRangeChange({ ...range, from: event.target.value })}
        />
        <TextField
          label={t("reports.to")}
          type="date"
          value={range.to}
          onChange={(event) => onRangeChange({ ...range, to: event.target.value })}
        />
      </div>
      {problem && (
        <p role="alert" className="font-medium text-danger-fg">
          {t(problem === "order" ? "reports.error.order" : "reports.error.tooLong")}
        </p>
      )}
      {!problem &&
        (overview.isPending ? (
          <Skeleton className="h-48" />
        ) : overview.isError ? (
          <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
        ) : (
          data && (
            <>
              {/* a labelled group of figures, not a form fieldset */}
              <div role="group" aria-label={t("chain.total")}>
                <p className="mb-2 text-sm text-muted">
                  {t("chain.totalHint", {
                    count: data.totals.centres,
                    total: data.centres.length,
                  })}
                </p>
                <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  {[
                    [t("chain.completed"), String(data.totals.byStatus.completed)],
                    [t("chain.revenue"), money(data.totals.revenueCents)],
                    [t("chain.collected"), money(data.totals.netCollectedCents)],
                    [t("chain.clients"), String(data.totals.visitingClients)],
                  ].map(([label, value]) => (
                    <div key={label} className="rounded-xl border border-line bg-surface p-4">
                      <dt className="text-sm text-muted">{label}</dt>
                      <dd className="mt-1 font-display text-2xl font-semibold tabular-nums">
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
              <div className="overflow-x-auto rounded-xl border border-line bg-surface">
                <table className="w-full min-w-[48rem] text-sm">
                  <thead>
                    <tr className="border-b border-line text-left text-muted">
                      <th scope="col" className="p-3 font-medium">
                        {t("chain.centre")}
                      </th>
                      {(
                        [
                          "chain.appointments",
                          "chain.completed",
                          "chain.revenue",
                          "chain.collected",
                          "chain.clients",
                          "chain.occupancy",
                          "chain.noShows",
                          "chain.lowStock",
                        ] as const
                      ).map((key) => (
                        <th key={key} scope="col" className="p-3 text-right font-medium">
                          {t(key)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.centres.map((row) => (
                      <CentreRow key={row.centreId ?? "own"} row={row} money={money} />
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-line font-semibold">
                      <th scope="row" className="p-3 text-left">
                        {t("chain.total")}
                      </th>
                      <td className="p-3 text-right tabular-nums">{data.totals.appointments}</td>
                      <td className="p-3 text-right tabular-nums">
                        {data.totals.byStatus.completed}
                      </td>
                      <td className="p-3 text-right tabular-nums">
                        {money(data.totals.revenueCents)}
                      </td>
                      <td className="p-3 text-right tabular-nums">
                        {money(data.totals.netCollectedCents)}
                      </td>
                      <td className="p-3 text-right tabular-nums">{data.totals.visitingClients}</td>
                      <td className="p-3 text-right">-</td>
                      <td className="p-3 text-right tabular-nums">
                        {formatRate(data.totals.noShowRate, locale)}
                      </td>
                      <td className="p-3 text-right tabular-nums">
                        {data.totals.lowStockProducts}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </>
          )
        ))}
      {problem === null && <Settlement range={range} />}
      <LinkedCentres />
    </section>
  );
}

/** What the centres owe each other for balances sold by one and spent in another. */
function Settlement({ range }: { range: Range }) {
  const { t, locale } = useI18n();
  const query = useQuery({
    queryKey: chainSettlementKey(range.from, range.to),
    queryFn: ({ signal }) => api().chain.settlement(range, signal),
    staleTime: 60_000,
  });
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const signed = (cents: number) => (cents > 0 ? `+${money(cents)}` : money(cents));
  return (
    <section aria-labelledby="chain-settlement" className="space-y-3">
      <h3 id="chain-settlement" className="font-semibold">
        {t("chain.settlement.title")}
      </h3>
      <p className="max-w-prose text-sm text-muted">{t("chain.settlement.lead")}</p>
      {query.isPending ? (
        <Skeleton className="h-24" />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : query.data.centres.length === 0 ? (
        <p className="text-sm text-muted">{t("chain.settlement.none")}</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full min-w-[36rem] text-sm">
            <thead>
              <tr className="border-b border-line text-left text-muted">
                <th scope="col" className="p-3 font-medium">
                  {t("chain.settlement.centre")}
                </th>
                <th scope="col" className="p-3 text-right font-medium">
                  {t("chain.settlement.owedToUs")}
                </th>
                <th scope="col" className="p-3 text-right font-medium">
                  {t("chain.settlement.owedByUs")}
                </th>
                <th scope="col" className="p-3 text-right font-medium">
                  {t("chain.settlement.net")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {query.data.centres.map((row) => (
                <tr key={row.centreId ?? row.name}>
                  <th scope="row" className="p-3 text-left font-medium">
                    {row.name}
                  </th>
                  <td className="p-3 text-right tabular-nums">
                    {money(row.owedToUsCents)}
                    <span className="block text-xs text-muted">
                      {t("chain.settlement.count", {
                        count: row.owedToUsCount,
                      })}
                    </span>
                  </td>
                  <td className="p-3 text-right tabular-nums">
                    {money(row.owedByUsCents)}
                    <span className="block text-xs text-muted">
                      {t("chain.settlement.count", {
                        count: row.owedByUsCount,
                      })}
                    </span>
                  </td>
                  <td className="p-3 text-right font-semibold tabular-nums">
                    {signed(row.netCents)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-line font-semibold">
                <th scope="row" className="p-3 text-left">
                  {t("chain.settlement.total")}
                </th>
                <td className="p-3 text-right tabular-nums">
                  {money(query.data.totals.owedToUsCents)}
                </td>
                <td className="p-3 text-right tabular-nums">
                  {money(query.data.totals.owedByUsCents)}
                </td>
                <td className="p-3 text-right tabular-nums">
                  {signed(query.data.totals.netCents)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {query.data && query.data.reversing > 0 && (
        <p className="text-sm text-warning-fg">
          {t("chain.settlement.reversing", { count: query.data.reversing })}
        </p>
      )}
    </section>
  );
}

function CentreRow({ row, money }: { row: ChainOverviewRow; money: (cents: number) => string }) {
  const { t, locale } = useI18n();
  const summary = row.summary;
  const name = row.centreId ? row.name : `${row.name} (${t("chain.thisCentre").toLowerCase()})`;
  return (
    <tr className="align-top">
      <th scope="row" className="p-3 text-left font-medium">
        <span className="block">{name}</span>
        {row.url && row.centreId && <OpenCentre id={row.centreId} url={row.url} name={row.name} />}
        {summary && summary.topServices.length > 0 && (
          <span className="block text-xs font-normal text-muted">
            {t("chain.topServices", {
              list: summary.topServices.map((item) => item.name).join(", "),
            })}
          </span>
        )}
      </th>
      {summary ? (
        <>
          <td className="p-3 text-right tabular-nums">{summary.appointments}</td>
          <td className="p-3 text-right tabular-nums">{summary.byStatus.completed}</td>
          <td className="p-3 text-right tabular-nums">{money(summary.revenueCents)}</td>
          <td className="p-3 text-right tabular-nums">{money(summary.netCollectedCents)}</td>
          <td className="p-3 text-right tabular-nums">{summary.visitingClients}</td>
          <td className="p-3 text-right tabular-nums">
            {formatRate(summary.occupancyRate, locale)}
          </td>
          <td className="p-3 text-right tabular-nums">{formatRate(summary.noShowRate, locale)}</td>
          <td className="p-3 text-right tabular-nums">{summary.lowStockProducts}</td>
        </>
      ) : (
        <td colSpan={8} className="p-3 text-danger-fg">
          {t(`chain.error.${row.error ?? "unreachable"}`)}
        </td>
      )}
    </tr>
  );
}

/** Posts a one-time pass to the other centre, which signs the same owner in there. */
export function enterCentre(pass: ChainSignIn) {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = pass.enterUrl;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "ticket";
  input.value = pass.ticket;
  form.append(input);
  document.body.append(form);
  form.submit();
}

/** Signs the owner in to another centre when its key allows it; otherwise opens it in a new tab. */
export function OpenCentre({
  id,
  url,
  name,
  path = "/admin/reports",
}: {
  id: string;
  url: string;
  name: string;
  /** Where "Abrir" lands in the other centre. */
  path?: string;
}) {
  const { t } = useI18n();
  const centres = useQuery({
    queryKey: chainCentresKey,
    queryFn: ({ signal }) => api().chain.centres(signal),
  });
  const signIn = useMutation({
    mutationFn: () => api().chain.signIn(id),
    onSuccess: enterCentre,
  });
  const canSignIn = centres.data?.centres
    .find((centre) => centre.id === id)
    ?.scopes.includes("chain:sign-in");
  if (!canSignIn)
    return (
      <a
        href={`${url}${path}`}
        target="_blank"
        rel="noreferrer"
        aria-label={t("chain.open", { name })}
        className="text-xs font-medium text-accent-text hover:underline"
      >
        {t("chain.openShort")}
      </a>
    );
  return (
    <span className="block">
      <Button
        variant="ghost"
        className="min-h-9 px-0 text-xs"
        loading={signIn.isPending}
        disabled={signIn.isPending}
        aria-label={t("chain.enter", { name })}
        onClick={() => signIn.mutate()}
      >
        {t("chain.enterShort")}
      </Button>
      {signIn.isError && (
        <span role="alert" className="block text-xs font-normal text-danger-fg">
          {t("chain.enterFailed")}
        </span>
      )}
    </span>
  );
}

function LinkedCentres() {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const online = useOnline();
  const centres = useQuery({
    queryKey: chainCentresKey,
    queryFn: ({ signal }) => api().chain.centres(signal),
  });
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [removing, setRemoving] = useState<ChainCentre | null>(null);
  const input = { name, url, apiKey };
  const valid = chainCentreInputSchema.safeParse(input).success;
  const add = useMutation({
    mutationFn: () => api().chain.addCentre(input),
    onSuccess: async () => {
      setName("");
      setUrl("");
      setApiKey("");
      await client.invalidateQueries({ queryKey: chainKey });
      toast.success(t("chain.added"));
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api().chain.removeCentre(id),
    onSuccess: async () => {
      setRemoving(null);
      await client.invalidateQueries({ queryKey: chainKey });
      toast.success(t("chain.removed"));
    },
  });
  const update = useMutation({
    mutationFn: ({ id, showInBooking }: { id: string; showInBooking: boolean }) =>
      api().chain.updateCentre(id, { showInBooking }),
    onSuccess: () => client.invalidateQueries({ queryKey: chainCentresKey }),
  });
  const refresh = useMutation({
    mutationFn: () => api().chain.refreshCentres(),
    onSuccess: (data) => client.setQueryData(chainCentresKey, data),
  });
  const count = centres.data?.centres.length ?? 0;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (valid && !add.isPending) add.mutate();
  };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">{t("chain.linked")}</h3>
        {count > 0 && (
          <Button
            variant="ghost"
            loading={refresh.isPending}
            disabled={!online || refresh.isPending}
            onClick={() => refresh.mutate()}
          >
            {t("chain.refresh")}
          </Button>
        )}
      </div>
      {centres.isError ? (
        <ErrorState error={centres.error} onRetry={() => void centres.refetch()} />
      ) : !centres.data ? (
        <Skeleton className="h-20" />
      ) : count === 0 ? (
        <p className="text-muted">{t("chain.none")}</p>
      ) : (
        <ul className="space-y-2">
          {centres.data.centres.map((centre) => (
            <li
              key={centre.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface p-4"
            >
              <div className="min-w-0">
                <p className="font-medium break-words">{centre.name}</p>
                <p className="text-sm break-all text-muted">
                  {centre.url} · <code>{centre.keyPrefix}…</code>
                </p>
                {centre.lastError ? (
                  <p className="text-sm text-danger-fg">{t(`chain.error.${centre.lastError}`)}</p>
                ) : (
                  centre.lastSeenAt && (
                    <p className="text-sm text-muted">
                      {t("chain.lastSeen", {
                        date: formatDateWithYear(centre.lastSeenAt.slice(0, 10), locale),
                      })}
                    </p>
                  )
                )}
                <p className="text-sm text-muted">
                  {centre.scopes.length
                    ? t("chain.shares", {
                        list: centre.scopes
                          .map((scope) => t(`integrations.scope.${scope}`))
                          .join(" · "),
                      })
                    : t("chain.sharesNothing")}
                </p>
                <label className="mt-2 flex min-h-11 items-center gap-3 text-sm">
                  <Checkbox
                    checked={centre.showInBooking}
                    disabled={update.isPending}
                    onChange={(event) =>
                      update.mutate({
                        id: centre.id,
                        showInBooking: event.target.checked,
                      })
                    }
                  />
                  <span>{t("chain.showInBooking")}</span>
                </label>
              </div>
              <Button
                variant="secondary"
                aria-label={t("chain.remove", { name: centre.name })}
                onClick={() => setRemoving(centre)}
              >
                {t("chain.removeShort")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {count < CHAIN_MAX_CENTRES ? (
        <form className="space-y-3 rounded-xl border border-line bg-surface p-5" onSubmit={submit}>
          <h4 className="font-medium">{t("chain.add")}</h4>
          <p className="max-w-prose text-sm text-muted">{t("chain.addHelp")}</p>
          <div className="grid gap-3 md:grid-cols-3">
            <TextField
              label={t("chain.name")}
              value={name}
              maxLength={80}
              disabled={add.isPending}
              onChange={(event) => setName(event.target.value)}
            />
            <TextField
              label={t("chain.url")}
              hint={t("chain.urlHelp")}
              value={url}
              inputMode="url"
              autoComplete="off"
              disabled={add.isPending}
              onChange={(event) => setUrl(event.target.value)}
            />
            <TextField
              label={t("chain.apiKey")}
              type="password"
              value={apiKey}
              autoComplete="off"
              disabled={add.isPending}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </div>
          {add.isError && (
            <p role="alert" className="text-sm font-medium text-danger-fg">
              {t("chain.addFailed")}
            </p>
          )}
          <Button
            type="submit"
            loading={add.isPending}
            disabled={!online || !valid || add.isPending}
          >
            {t("chain.save")}
          </Button>
        </form>
      ) : (
        <p className="text-sm text-muted">{t("chain.max", { count: CHAIN_MAX_CENTRES })}</p>
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        onConfirm={() => removing && remove.mutate(removing.id)}
        title={t("chain.removeTitle", { name: removing?.name ?? "" })}
        description={t("chain.removeHelp")}
        confirmLabel={t("chain.removeConfirm")}
        cancelLabel={t("admin.cancel")}
        pending={remove.isPending}
        destructive
      >
        {remove.isError && <ErrorState error={remove.error} />}
      </ConfirmDialog>
    </div>
  );
}
