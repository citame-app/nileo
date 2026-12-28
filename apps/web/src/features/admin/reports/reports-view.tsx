import { ApiError } from "@sob/api-client";
import {
  type ReportBreakdownKind,
  type ReportBreakdownRow,
  type ReportSummary,
  type ReportTrend,
  reportBreakdownKinds,
  type UserRole,
} from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { createColumnHelper, type SortingState } from "@tanstack/react-table";
import { lazy, type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { ChartFrame } from "~/components/ui/chart-frame";
import { DataTable, type DataTableFeatures } from "~/components/ui/data-table";
import { DownloadIcon, ChartIcon } from "~/components/ui/icons";
import { SelectField } from "~/components/ui/select-field";
import { EmptyState, ErrorState, Skeleton } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { reportQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { formatDateWithYear, formatMoney, localDateOf, monthShort } from "~/lib/format";
import { useNow } from "../use-now";
import { AppointmentOutcomes } from "./appointment-outcomes";
import { ClientRanking } from "./client-ranking";
import {
  ClientReportView,
  clientCollectionsReportCsv,
  clientFrequencyReportCsv,
  clientGroupReportCsv,
  clientReportCsv,
} from "./client-report";
import { ClientsAtRisk } from "./clients-at-risk";
import { ReportFilterBar } from "./filter-bar";
import { formatChange, percentChange, previousRange, trendPoints } from "./finance-logic";
import { formatRate, hasOccupancyMinutes, reportToCsv, sortBy } from "./logic";
import { type ReportsSearch, rangeError, resolveRange } from "./range";
import { StaffOccupancy } from "./staff-occupancy";
import { RankList, ReportPanel, ReportSection } from "./report-ui";
import { StaffWorkReport } from "./staff-work";

const breakdownHelper = createColumnHelper<DataTableFeatures, ReportBreakdownRow>();
const breakdownStatuses = ["booked", "completed", "cancelled", "no_show"] as const;
const promotionBreakdownKinds = [...reportBreakdownKinds, "promotion"] as const;
type BreakdownKind = ReportBreakdownKind | "promotion";
const BREAKDOWN_PAGE_SIZE = 15;
// Ranked by what each list is about: services by how often, the team by revenue.
const TOP_SORT: SortingState = [{ id: "count", desc: true }];
const STAFF_SORT: SortingState = [{ id: "revenue", desc: true }];
const RevenueChart = lazy(() =>
  import("./charts").then((module) => ({ default: module.RevenueChart })),
);
const StatusChart = lazy(() =>
  import("./charts").then((module) => ({ default: module.StatusChart })),
);
const TrendChart = lazy(() =>
  import("./charts").then((module) => ({ default: module.TrendChart })),
);

/** The summary and data table are independent of SVG plotting and remain immediately available. */
function ReportPlot({ children }: { children: ReactNode }) {
  const container = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!container.current || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: "80px" },
    );
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={container} className="h-64 min-w-0">
      {visible && <Suspense fallback={null}>{children}</Suspense>}
    </div>
  );
}

export function ReportsView({
  search,
  onSearchChange,
  role,
  now: fixedNow,
  showClients = false,
  visible = true,
  showBusinessOverview = false,
  viewerId,
}: {
  search: ReportsSearch;
  onSearchChange: (search: ReportsSearch) => void;
  role: UserRole;
  now?: Date;
  showClients?: boolean;
  visible?: boolean;
  showBusinessOverview?: boolean;
  viewerId?: string;
}) {
  const { t, locale, timeZone } = useI18n();
  const toast = useToast();
  const ticking = useNow(60_000);
  const now = fixedNow ?? ticking;
  const today = localDateOf(now.toISOString(), timeZone);
  const range = resolveRange(search, today);
  const problem = rangeError(range);
  const scoped = { ...range, ...(search.staff ? { staffId: search.staff } : {}) };
  const query = useQuery({
    ...reportQuery(
      {
        ...scoped,
        currency: search.currency,
        businessOverview: showBusinessOverview && !showClients ? "1" : undefined,
      },
      viewerId,
    ),
    enabled: visible && problem === null && !showClients,
  });
  const previous = useQuery({
    ...reportQuery(
      {
        ...previousRange(range),
        ...(search.staff ? { staffId: search.staff } : {}),
        currency: query.data?.currency ?? search.currency,
        businessOverview: showBusinessOverview && !showClients ? "1" : undefined,
      },
      viewerId,
    ),
    enabled: visible && problem === null && !showClients && query.isSuccess,
  });
  const trend = useQuery({
    queryKey: ["admin", "report", "trend", search.staff ?? null, viewerId],
    queryFn: ({ signal }) =>
      api().admin.reportTrend(search.staff ? { staffId: search.staff } : {}, signal),
    enabled: visible && problem === null && !showClients,
    staleTime: 60_000,
  });
  const clients = useQuery({
    queryKey: ["admin", "report", "clients", scoped],
    queryFn: () => api().admin.clientReport(scoped),
    enabled: visible && problem === null && showClients,
  });

  const denied =
    query.error instanceof ApiError && (query.error.status === 401 || query.error.status === 403);
  const report = showClients || denied ? undefined : query.data;
  const hasOccupancy = report ? hasOccupancyMinutes(report.perStaff) : false;
  const canExportSummary = report && (report.totals.appointments > 0 || hasOccupancy);
  const currency = report?.currency ?? "EUR";
  const money = (cents: number) => formatMoney(cents, currency, locale);
  const day = (date: string) => formatDateWithYear(date, locale);

  const topRows = useMemo(
    () =>
      sortBy(report?.topServices ?? [], TOP_SORT, {
        count: (r) => r.count,
        revenue: (r) => r.revenueCents,
        name: (r) => r.name.toLowerCase(),
      }),
    [report],
  );
  const staffRows = useMemo(
    () =>
      sortBy(report?.perStaff ?? [], STAFF_SORT, {
        appointments: (r) => r.appointments,
        revenue: (r) => r.revenueCents,
        name: (r) => r.displayName.toLowerCase(),
        noShows: (r) => r.byStatus.no_show,
        rate: (r) => r.noShowRate ?? -1,
      }),
    [report],
  );

  function exportCsv() {
    const data =
      showClients && clients.data
        ? clientReportCsv(clients.data)
        : report
          ? reportToCsv(report)
          : undefined;
    if (!data) return;
    downloadCsv(data, showClients ? "clients" : "report");
  }

  function downloadCsv(data: string, name: string) {
    downloadFile(data, `${name}-${range.from}-${range.to}.csv`);
  }

  function downloadFile(data: string, filename: string) {
    const blob = new Blob([data], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast.success(t("reports.export.done"));
  }

  const totals = report?.totals;
  const before = previous.data;
  const overviewBefore = before?.businessOverview;
  /** Change against the previous period of the same length, once it has loaded. */
  const change = (current: number | null, prior: number | null | undefined) =>
    prior === undefined ? undefined : formatChange(percentChange(current, prior), locale);
  const overview = showBusinessOverview ? report?.businessOverview : undefined;
  type Tile = {
    label: string;
    value: string;
    warning?: string;
    change?: string | null;
    /** Rising is bad news (no-shows): the colours swap. */
    inverse?: boolean;
  };
  const billed: Tile | undefined = totals && {
    label: t("reports.tile.revenue"),
    value: money(totals.revenueCents),
    warning: totals.unpricedServices
      ? t("reports.revenue.pendingCount", { count: totals.unpricedServices })
      : undefined,
    change: change(totals.revenueCents, before?.totals.revenueCents),
  };
  const appointments: Tile | undefined = totals && {
    label: t("reports.tile.appointments"),
    value: String(totals.appointments),
    change: change(totals.appointments, before?.totals.appointments),
  };
  const completed: Tile | undefined = totals && {
    label: t("reports.tile.completed"),
    value: String(totals.byStatus.completed),
    change: change(totals.byStatus.completed, before?.totals.byStatus.completed),
  };
  const noShows: Tile | undefined = totals && {
    label: t("reports.tile.noShowRate"),
    value: formatRate(totals.noShowRate, locale),
    change: change(totals.noShowRate, before ? before.totals.noShowRate : undefined),
    inverse: true,
  };
  /** The four figures that answer "how are we doing?"; the rest sit in one quiet row. */
  const [primary, secondary]: [Tile[], Tile[]] =
    totals && billed && appointments && completed && noShows
      ? overview
        ? [
            [
              {
                label: t("reports.overview.netCollections"),
                value: formatMoney(overview.netCollectedCents, "EUR", locale),
                change: change(overview.netCollectedCents, overviewBefore?.netCollectedCents),
              },
              appointments,
              {
                label: t("reports.overview.occupancy"),
                value: formatRate(overview.occupancyRate, locale),
                change: change(
                  overview.occupancyRate,
                  overviewBefore ? overviewBefore.occupancyRate : undefined,
                ),
              },
              noShows,
            ],
            [
              billed,
              completed,
              {
                label: t("reports.overview.visitingClients"),
                value: String(overview.visitingClients),
                change: change(overview.visitingClients, overviewBefore?.visitingClients),
              },
              {
                label: t("reports.overview.lowStock"),
                value: String(overview.lowStockProducts),
              },
            ],
          ]
        : [[billed, appointments, completed, noShows], []]
      : [[], []];

  const occupancyRate = (row: ReportSummary["perStaff"][number]) =>
    row.occupancy ? formatRate(row.occupancy.occupancyRate, locale) : undefined;
  const totalOccupancy = report?.perStaff.reduce(
    (sum, row) => ({
      reserved: sum.reserved + (row.occupancy?.reservedMinutes ?? 0),
      available:
        sum.available +
        Math.max(0, (row.occupancy?.scheduledMinutes ?? 0) - (row.occupancy?.blockedMinutes ?? 0)),
    }),
    { reserved: 0, available: 0 },
  );

  return (
    <div className="space-y-4">
      <ReportFilterBar
        search={search}
        onSearchChange={onSearchChange}
        range={range}
        showStaff={role === "owner"}
      >
        {/* Only worth a control when the salon sells in more than one currency. */}
        {!showClients && (report?.currencies?.length ?? 0) > 1 && (
          <SelectField
            className="w-28 max-w-full"
            label={t("reportsUx.currency")}
            value={report ? currency : ""}
            disabled={!report?.currencies?.length}
            options={
              report
                ? [...new Set([currency, ...(report.currencies ?? [])])].map((value) => ({
                    value,
                    label: value,
                  }))
                : [{ value: "", label: "—" }]
            }
            onChange={(value) => onSearchChange({ ...search, currency: value })}
          />
        )}
        <Button
          variant="secondary"
          className="ml-auto"
          disabled={
            Boolean(problem) || (showClients ? !clients.data?.rows.length : !canExportSummary)
          }
          onClick={exportCsv}
        >
          <DownloadIcon />
          {t("reports.export")}
        </Button>
      </ReportFilterBar>

      {problem && (
        <p
          role="alert"
          className="rounded-lg border border-danger-fg/40 bg-danger-soft p-3 font-medium text-danger-fg"
        >
          {t(problem === "order" ? "reports.error.order" : "reports.error.tooLong")}
        </p>
      )}

      {showClients &&
        !problem &&
        (clients.isPending ? (
          <Skeleton className="h-48" />
        ) : clients.isError ? (
          <ErrorState error={clients.error} onRetry={() => void clients.refetch()} />
        ) : (
          <>
            <ClientReportView
              key="client-report"
              report={clients.data}
              onExportGroups={() => {
                const groups = clients.data?.groups;
                if (groups?.length) downloadCsv(clientGroupReportCsv(groups), "client-groups");
              }}
              onExportFrequency={() => {
                const frequency = clients.data?.frequency;
                if (frequency) downloadCsv(clientFrequencyReportCsv(frequency), "client-frequency");
              }}
              onExportCollections={() => {
                const collections = clients.data?.topCollections;
                if (collections?.length)
                  downloadCsv(clientCollectionsReportCsv(collections), "client-net-collections");
              }}
            />
            <div className="space-y-3">
              <div id="report-ranking">
                <ClientRanking filters={scoped} />
              </div>
              <div id="report-at-risk">
                <ClientsAtRisk />
              </div>
            </div>
          </>
        ))}
      {!showClients && !problem && query.isPending && (
        <div role="status" aria-label={t("admin.loading")} className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {Array.from({ length: 4 }, (_, i) => (
              // static placeholders
              <Skeleton key={i} className="h-24" />
            ))}
          </div>
          <Skeleton className="h-72" />
        </div>
      )}
      {!showClients && !problem && query.isError && (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      )}

      {report && !problem && (
        <>
          {/* a labelled group of figures, not a form fieldset */}
          <div id="report-kpis" role="group" aria-label={t("reports.tiles")} className="space-y-3">
            <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {primary.map((tile) => (
                <div key={tile.label} className="rounded-xl border border-line bg-surface p-4">
                  <dt className="text-sm text-muted">{tile.label}</dt>
                  <dd className="mt-1 font-display text-2xl font-semibold tabular-nums sm:text-3xl">
                    {tile.value}
                  </dd>
                  {tile.change !== undefined && (
                    <dd className="mt-1.5 text-xs">
                      <ChangePill change={tile.change} inverse={tile.inverse} />
                    </dd>
                  )}
                  {tile.warning && (
                    <dd className="mt-1 text-xs font-medium text-warning-fg">{tile.warning}</dd>
                  )}
                </div>
              ))}
            </dl>
            {secondary.length > 0 && (
              <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border border-line bg-surface px-4 py-3 lg:grid-cols-4">
                {secondary.map((tile) => (
                  <div key={tile.label} className="min-w-0">
                    <dt className="text-xs text-muted">{tile.label}</dt>
                    <dd className="inline font-semibold tabular-nums">{tile.value}</dd>
                    {tile.change !== undefined && (
                      <dd className="ms-2 inline">
                        <ChangePill change={tile.change} inverse={tile.inverse} bare />
                      </dd>
                    )}
                    {tile.warning && (
                      <dd className="text-xs font-medium text-warning-fg">{tile.warning}</dd>
                    )}
                  </div>
                ))}
              </dl>
            )}
          </div>

          {report.totals.appointments === 0 ? (
            <EmptyState
              icon={<ChartIcon width={24} height={24} />}
              title={t("reports.empty.title")}
              description={t("reports.empty.body")}
            />
          ) : (
            <>
              <div id="report-daily" className="grid gap-4 xl:grid-cols-2">
                <ChartFrame
                  title={t("reports.chart.revenue")}
                  summary={t("reports.chart.revenue.summary", {
                    total: money(report.totals.revenueCents),
                    from: day(report.from),
                    to: day(report.to),
                  })}
                  table={{
                    caption: t("reports.chart.revenue"),
                    columns: [t("reports.col.date"), t("reports.col.revenue")],
                    rows: report.series.map((d) => [day(d.date), money(d.revenueCents)]),
                  }}
                >
                  <ReportPlot>
                    <RevenueChart series={report.series} currency={currency} />
                  </ReportPlot>
                </ChartFrame>
                <ChartFrame
                  title={t("reports.chart.status")}
                  summary={t("reports.chart.status.summary", {
                    count: report.totals.appointments,
                    from: day(report.from),
                    to: day(report.to),
                    completed: report.totals.byStatus.completed,
                    noShow: report.totals.byStatus.no_show,
                    cancelled: report.totals.byStatus.cancelled,
                    booked: report.totals.byStatus.booked,
                  })}
                  table={{
                    caption: t("reports.chart.status"),
                    columns: [
                      t("reports.col.date"),
                      t("reports.status.completed"),
                      t("reports.status.booked"),
                      t("reports.status.no_show"),
                      t("reports.status.cancelled"),
                    ],
                    rows: report.series.map((d) => [
                      day(d.date),
                      String(d.byStatus.completed),
                      String(d.byStatus.booked),
                      String(d.byStatus.no_show),
                      String(d.byStatus.cancelled),
                    ]),
                  }}
                >
                  <ReportPlot>
                    <StatusChart
                      series={report.series}
                      labels={{
                        completed: t("reports.status.completed"),
                        booked: t("reports.status.booked"),
                        no_show: t("reports.status.no_show"),
                        cancelled: t("reports.status.cancelled"),
                      }}
                    />
                  </ReportPlot>
                </ChartFrame>
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                <ReportPanel id="top-services" title={t("reports.top.title")}>
                  <RankList
                    label={t("reports.top.title")}
                    empty={t("reports.top.empty")}
                    rows={topRows.map((row) => ({
                      key: row.name,
                      name: row.name,
                      amount: row.count,
                      detail: [
                        `${row.count} ${t("reports.col.count").toLowerCase()}`,
                        row.unpricedServices && row.unpricedServices < row.count
                          ? t("reports.revenue.pendingCount", { count: row.unpricedServices })
                          : undefined,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                      value:
                        row.unpricedServices === row.count
                          ? t("reports.revenue.noKnownPrice")
                          : money(row.revenueCents),
                    }))}
                  />
                </ReportPanel>
                <ReportPanel id="by-staff" title={t("reports.team.title")}>
                  <RankList
                    label={t("reports.staff.title")}
                    empty={t("reports.staff.empty")}
                    rows={staffRows.map((row) => ({
                      key: row.staffId,
                      name: row.displayName,
                      amount: row.revenueCents,
                      value: money(row.revenueCents),
                      detail: [
                        `${row.appointments} ${t("reports.col.appointments").toLowerCase()}`,
                        row.noShowRate
                          ? `${formatRate(row.noShowRate, locale)} ${t("reports.col.noShows").toLowerCase()}`
                          : undefined,
                        occupancyRate(row) &&
                          `${occupancyRate(row)} ${t("reports.occupancy.rate").toLowerCase()}`,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    }))}
                  />
                </ReportPanel>
              </div>
            </>
          )}

          {trend.data && (
            <div id="report-trend">
              <TrendSection trend={trend.data} />
            </div>
          )}

          <div className="space-y-3">
            {report.totals.appointments > 0 && report.appointmentBreakdown && (
              <AppointmentBreakdown
                breakdown={report.appointmentBreakdown}
                promotionBreakdown={report.promotionBreakdown}
              />
            )}
            {report.totals.appointments > 0 && (
              <div id="report-outcomes">
                <AppointmentOutcomes
                  filters={{ ...range, staffId: search.staff, currency: report.currency }}
                  count={report.totals.byStatus.cancelled + report.totals.byStatus.no_show}
                />
              </div>
            )}
            {hasOccupancy && (
              <StaffOccupancy
                staff={report.perStaff}
                rate={
                  totalOccupancy && totalOccupancy.available > 0
                    ? formatRate(totalOccupancy.reserved / totalOccupancy.available, locale)
                    : undefined
                }
              />
            )}
          </div>
          {visible && report.perStaff.length === 1 && report.perStaff[0] && (
            <StaffWorkReport
              staffId={report.perStaff[0].staffId}
              viewerId={viewerId}
              today={today}
              range={range}
              onDownload={downloadFile}
            />
          )}
        </>
      )}
    </div>
  );
}

/**
 * The change against the previous period of the same length: an arrow and a percentage, green
 * when it is good news. The words "vs previous period" are there for screen readers only.
 */
function ChangePill({
  change,
  inverse = false,
  bare = false,
}: {
  change: string | null;
  inverse?: boolean;
  bare?: boolean;
}) {
  const { t } = useI18n();
  // Nothing to compare with: say nothing rather than add a line to read.
  if (change === null) return <span className="sr-only">{t("reports.change.none")}</span>;
  const down = change.startsWith("-") || change.startsWith("−");
  const flat = !down && !change.startsWith("+");
  const good = inverse ? down : !down;
  const tone = flat
    ? "bg-sunken text-muted"
    : good
      ? "bg-success-soft text-success-fg"
      : "bg-danger-soft text-danger-fg";
  return (
    <span
      className={`inline-flex items-center gap-0.5 rounded-full tabular-nums ${bare ? `bg-transparent text-xs font-medium ${tone.split(" ")[1]}` : `px-2 py-0.5 ${tone}`}`}
    >
      <span aria-hidden="true">{flat ? "" : down ? "▼ " : "▲ "}</span>
      {change}
      <span className="sr-only"> {t("reports.change.suffix")}</span>
    </span>
  );
}

function TrendSection({ trend }: { trend: ReportTrend }) {
  const { t, locale } = useI18n();
  const showMoney = trend.months.some((m) => m.netCollectedCents !== null);
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const month = (value: string) => `${monthShort(`${value}-01`, locale)} ${value.slice(0, 4)}`;
  const forecast = trend.forecast;
  return (
    <ChartFrame
      title={t("reports.trend.title")}
      summary={t("reports.trend.summary")}
      table={{
        caption: t("reports.trend.title"),
        columns: [
          t("reports.col.month"),
          t("reports.trend.appointments"),
          ...(showMoney ? [t("reports.trend.netCollected")] : []),
        ],
        rows: trend.months.map((m) => [
          month(m.month),
          String(m.appointments),
          ...(showMoney ? [money(m.netCollectedCents ?? 0)] : []),
        ]),
      }}
    >
      <ReportPlot>
        <TrendChart
          points={trendPoints(trend)}
          showMoney={showMoney}
          labels={{
            appointments: t("reports.trend.appointments"),
            netCollected: t("reports.trend.netCollected"),
            forecastAppointments: t("reports.trend.forecastAppointments"),
            forecastNetCollected: t("reports.trend.forecastNetCollected"),
          }}
        />
      </ReportPlot>
      {forecast && (
        <p className="text-sm text-muted">
          {forecast.netCollectedCents === null
            ? t("reports.trend.forecastNoteCount", {
                month: month(forecast.month),
                appointments: forecast.appointments,
              })
            : t("reports.trend.forecastNote", {
                month: month(forecast.month),
                appointments: forecast.appointments,
                amount: money(forecast.netCollectedCents),
              })}
          {forecast.pendingPriceAppointments > 0 &&
            ` ${t("reports.trend.pending", { count: forecast.pendingPriceAppointments })}`}
        </p>
      )}
    </ChartFrame>
  );
}

function AppointmentBreakdown({
  breakdown,
  promotionBreakdown,
}: {
  breakdown: NonNullable<ReportSummary["appointmentBreakdown"]>;
  promotionBreakdown?: ReportBreakdownRow[];
}) {
  const { t } = useI18n();
  const [selectedKind, setKind] = useState<BreakdownKind>("hour");
  const kinds = promotionBreakdown ? promotionBreakdownKinds : reportBreakdownKinds;
  const kind = selectedKind === "promotion" && !promotionBreakdown ? "hour" : selectedKind;
  const [requestedPage, setPage] = useState(1);
  const [sorting, setSorting] = useState<SortingState>([]);
  const columns = useMemo(
    () =>
      breakdownHelper.columns([
        breakdownHelper.accessor((row) => row.label ?? t("reports.breakdown.uncategorized"), {
          id: "label",
          header: t(`reports.breakdown.${kind}`),
          cell: (info) => <span className="wrap-anywhere">{info.getValue()}</span>,
          meta: { cardTitle: true },
        }),
        breakdownHelper.accessor("appointments", {
          header: t("reports.col.appointments"),
          meta: { numeric: true },
        }),
        ...breakdownStatuses.map((status) =>
          breakdownHelper.accessor((row) => row.byStatus[status], {
            id: status,
            header: t(`reports.status.${status}`),
            meta: { numeric: true },
          }),
        ),
      ]),
    [kind, t],
  );
  const rows = useMemo(
    () =>
      sortBy(kind === "promotion" ? (promotionBreakdown ?? []) : breakdown[kind], sorting, {
        label: (row) => (row.label ?? t("reports.breakdown.uncategorized")).toLowerCase(),
        appointments: (row) => row.appointments,
        booked: (row) => row.byStatus.booked,
        completed: (row) => row.byStatus.completed,
        cancelled: (row) => row.byStatus.cancelled,
        no_show: (row) => row.byStatus.no_show,
      }),
    [breakdown, kind, promotionBreakdown, sorting, t],
  );
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(rows.length / BREAKDOWN_PAGE_SIZE)));
  return (
    <ReportSection id="appointments-breakdown" title={t("reports.breakdown.title")}>
      <DataTable
        label={t("reports.breakdown.title")}
        columns={columns}
        data={rows.slice((page - 1) * BREAKDOWN_PAGE_SIZE, page * BREAKDOWN_PAGE_SIZE)}
        getRowId={(row) => row.key}
        total={rows.length}
        page={page}
        pageSize={BREAKDOWN_PAGE_SIZE}
        paginate={rows.length > BREAKDOWN_PAGE_SIZE}
        sorting={sorting}
        onSortingChange={(next) => {
          setSorting(next);
          setPage(1);
        }}
        onPageChange={setPage}
        empty={<p className="text-muted">{t("reports.breakdown.empty")}</p>}
        toolbar={
          <SelectField
            className="w-52 max-w-full"
            label={t("reports.breakdown.group")}
            value={kind}
            options={kinds.map((value) => ({
              value,
              label: t(`reports.breakdown.${value}`),
            }))}
            onChange={(value) => {
              const next = kinds.find((option) => option === value);
              if (!next) return;
              setKind(next);
              setSorting([]);
              setPage(1);
            }}
          />
        }
      />
    </ReportSection>
  );
}
