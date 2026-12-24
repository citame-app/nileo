/**
 * How the centre is doing over a period, against the period before: what the services brought in,
 * what was collected, appointments and no-shows, occupancy, new and returning clients, the top
 * services, and each professional's work. Mirrors the web's reports (`/admin/reports`); its CSV
 * exports stay on the web.
 */
import {
  canViewBusinessOverview,
  type ReportClients,
  type ReportSummary,
  type ReportTrend,
} from "@sob/contracts";
import { computed, List, resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { dateIn, formatMoney } from "../../format";
import { useNav } from "../../nav";
import {
  Card,
  Divider,
  EmptyState,
  ErrorState,
  Loading,
  Row,
  SectionTitle,
  Segmented,
} from "../../ui/kit";
import {
  Bars,
  formatCount,
  formatPercent,
  formatRange,
  HBars,
  Kpi,
  KpiGrid,
  Notice,
  Page,
  PeriodPicker,
  shortDay,
  shortMonth,
} from "./parts";
import { type Period, presetRange, previousRange, type Range, rangeProblem } from "./period";

type ReportView = "overview" | "team";
type Section = "period" | "kpis" | "chart" | "trend" | "services" | "more" | "staffChart" | "staff";

interface Loaded {
  summary: ReportSummary;
  clients: ReportClients | null;
}

export function Reports(props: { view?: ReportView }) {
  const nav = useNav();
  const today = () => dateIn(new Date(), timeZone());
  const period = signal<Period>({ kind: "month", ...presetRange("month", today()) });
  const view = signal<ReportView>(props.view ?? "overview");

  const access = () => permissions();
  const canSee = () => access()?.financialReports === true;
  const overview = () => {
    const current = access();
    return current ? canViewBusinessOverview(current) : false;
  };
  const canClients = () => access()?.financialReports === true && access()?.clients === true;
  const problem = () => rangeProblem(period());

  async function load(range: Range, abort?: AbortSignal): Promise<Loaded> {
    const api = requireApi();
    const [summary, clients] = await Promise.all([
      api.admin.reports(
        { ...range, ...(overview() ? { businessOverview: "1" as const } : {}) },
        abort,
      ),
      canClients() ? api.admin.clientReport(range) : Promise.resolve(null),
    ]);
    return { summary, clients };
  }

  const current = resource(
    () => (canSee() && !problem() ? { from: period().from, to: period().to } : null),
    (range, { signal: abort }) => load(range, abort),
  );
  // The comparison is best-effort: without it the figures still show, with no change under them.
  const previous = resource(
    () => (canSee() && !problem() ? previousRange(period()) : null),
    (range, { signal: abort }) => load(range, abort).catch(() => null),
  );

  // Twelve months ending this month, with the forecast for the current one; best-effort too.
  const trend = resource(
    () => (canSee() ? { key: "trend" } : null),
    (_key, { signal: abort }) =>
      requireApi()
        .admin.reportTrend({}, abort)
        .catch((): ReportTrend | null => null),
  );

  function refresh() {
    void current.refetch();
    void previous.refetch();
    void trend.refetch();
  }

  const report = () => current()?.summary;
  const before = () => previous()?.summary;
  const currency = () => report()?.currency ?? "EUR";
  const money = (cents: number) => formatMoney(cents, currency(), displayLocale());

  const sections = computed((): Section[] => {
    if (!report()) return ["period"];
    return view() === "overview"
      ? ["period", "kpis", "chart", "trend", "services", "more"]
      : ["period", "staffChart", "staff"];
  });

  const averageTicket = (summary: ReportSummary | undefined) =>
    summary && summary.totals.byStatus.completed > 0
      ? Math.round(summary.totals.revenueCents / summary.totals.byStatus.completed)
      : null;

  const kpis = () => {
    const now = report();
    const then = before();
    if (!now) return null;
    const locale = displayLocale();
    const avg = averageTicket(now);
    return (
      <View class="gap-3">
        <If when={(now.currencies?.length ?? 0) > 1}>
          <Notice
            tone="info"
            text={t("business.reports.mixedCurrencies", { currency: currency() })}
          />
        </If>
        <KpiGrid>
          <Kpi
            testID="kpi-revenue"
            label={t("business.reports.revenue")}
            value={money(now.totals.revenueCents)}
            now={now.totals.revenueCents}
            before={then?.totals.revenueCents}
            hint={
              now.totals.unpricedServices
                ? t("business.reports.unpriced", { count: now.totals.unpricedServices })
                : undefined
            }
          />
          <If when={now.businessOverview}>
            {(business) => (
              <Kpi
                testID="kpi-collected"
                label={t("business.reports.collected")}
                value={formatMoney(business().netCollectedCents, "EUR", locale)}
                now={business().netCollectedCents}
                before={then?.businessOverview?.netCollectedCents}
              />
            )}
          </If>
        </KpiGrid>
        <KpiGrid>
          <Kpi
            testID="kpi-appointments"
            label={t("business.reports.appointments")}
            value={formatCount(now.totals.appointments, locale)}
            now={now.totals.appointments}
            before={then?.totals.appointments}
            hint={t("business.reports.completedCount", {
              count: formatCount(now.totals.byStatus.completed, locale),
            })}
          />
          <Kpi
            testID="kpi-no-show"
            label={t("business.reports.noShows")}
            value={formatPercent(now.totals.noShowRate, locale)}
            now={now.totals.noShowRate}
            before={then ? then.totals.noShowRate : undefined}
            inverse
            hint={t("business.reports.noShowCount", {
              count: formatCount(now.totals.byStatus.no_show, locale),
              cancelled: formatCount(now.totals.byStatus.cancelled, locale),
            })}
          />
        </KpiGrid>
        <KpiGrid>
          <If when={now.businessOverview}>
            {(business) => (
              <Kpi
                testID="kpi-occupancy"
                label={t("business.reports.occupancy")}
                value={formatPercent(business().occupancyRate, locale)}
                now={business().occupancyRate}
                before={then ? (then.businessOverview?.occupancyRate ?? null) : undefined}
              />
            )}
          </If>
          <Kpi
            testID="kpi-ticket"
            label={t("business.reports.averageTicket")}
            value={avg === null ? "–" : money(avg)}
            now={avg}
            before={then ? averageTicket(then) : undefined}
          />
        </KpiGrid>
        <If when={now.businessOverview || current()?.clients}>
          <KpiGrid>
            <If when={now.businessOverview}>
              {(business) => (
                <Kpi
                  testID="kpi-visiting"
                  label={t("business.reports.visiting")}
                  value={formatCount(business().visitingClients, locale)}
                  now={business().visitingClients}
                  before={then?.businessOverview?.visitingClients}
                />
              )}
            </If>
            <If when={current()?.clients}>
              {(clients) => (
                <Kpi
                  testID="kpi-new-clients"
                  label={t("business.reports.newClients")}
                  value={formatCount(clients().totals.newClients, locale)}
                  now={clients().totals.newClients}
                  before={previous()?.clients?.totals.newClients}
                  hint={t("business.reports.returning", {
                    count: formatCount(clients().totals.returningClients, locale),
                  })}
                />
              )}
            </If>
          </KpiGrid>
        </If>
        <Text class="px-1 text-xs text-muted-foreground">
          {t("business.reports.comparedWith", {
            range: formatRange(previousRange(period()), locale),
          })}
        </Text>
      </View>
    );
  };

  const chart = () => {
    const now = report();
    if (!now || now.series.length < 2) return null;
    const locale = displayLocale();
    const first = now.series[0];
    const last = now.series[now.series.length - 1];
    return (
      <View>
        <SectionTitle>{t("business.reports.revenueByDay")}</SectionTitle>
        <Card class="p-4">
          <Bars
            testID="revenue-chart"
            values={now.series.map((day) => ({ key: day.date, value: day.revenueCents }))}
            startLabel={first ? shortDay(first.date, locale) : ""}
            endLabel={last ? shortDay(last.date, locale) : ""}
            accessibilityLabel={t("business.reports.chartLabel", {
              range: formatRange(now, locale),
              total: money(now.totals.revenueCents),
            })}
          />
        </Card>
      </View>
    );
  };

  const trendChart = () => {
    const data = trend();
    if (!data) return null;
    const locale = displayLocale();
    const month = (value: string) => shortMonth(value, locale);
    const first = data.months[0];
    const last = data.months[data.months.length - 1];
    const money = data.months.every((m) => m.netCollectedCents !== null);
    const forecast = data.forecast;
    const series = (pick: (m: ReportTrend["months"][number]) => number) =>
      data.months.map((m) => ({ key: m.month, value: Math.max(0, pick(m)) }));
    const range = first && last ? `${month(first.month)} – ${month(last.month)}` : "";
    return (
      <View>
        <SectionTitle>{t("business.reports.trend")}</SectionTitle>
        <Card class="gap-4 p-4">
          <If when={money}>
            <Text class="text-sm font-semibold text-foreground">
              {t("business.reports.trendCollected")}
            </Text>
            <Bars
              testID="trend-collected"
              values={series((m) => m.netCollectedCents ?? 0)}
              startLabel={first ? month(first.month) : ""}
              endLabel={last ? month(last.month) : ""}
              accessibilityLabel={t("business.reports.trendLabel", {
                label: t("business.reports.trendCollected"),
                range,
              })}
            />
          </If>
          <Text class="text-sm font-semibold text-foreground">
            {t("business.reports.trendAppointments")}
          </Text>
          <Bars
            testID="trend-appointments"
            values={series((m) => m.appointments)}
            startLabel={first ? month(first.month) : ""}
            endLabel={last ? month(last.month) : ""}
            accessibilityLabel={t("business.reports.trendLabel", {
              label: t("business.reports.trendAppointments"),
              range,
            })}
          />
          <If when={forecast}>
            {(next) => (
              <Text testID="trend-forecast" class="text-sm text-muted-foreground">
                {next().netCollectedCents === null
                  ? t("business.reports.forecastCount", {
                      month: month(next().month),
                      appointments: formatCount(next().appointments, locale),
                    })
                  : t("business.reports.forecast", {
                      month: month(next().month),
                      appointments: formatCount(next().appointments, locale),
                      amount: formatMoney(next().netCollectedCents ?? 0, "EUR", locale),
                    })}
              </Text>
            )}
          </If>
        </Card>
      </View>
    );
  };

  const services = () => {
    const now = report();
    if (!now) return null;
    const locale = displayLocale();
    return (
      <View>
        <SectionTitle>{t("business.reports.topServices")}</SectionTitle>
        <Card>
          <If when={now.topServices.length} else={<Row title={t("business.reports.noServices")} />}>
            <HBars
              testID="top-services"
              rows={now.topServices.slice(0, 8).map((service) => ({
                key: service.serviceId ?? service.name,
                label: service.name,
                value: service.revenueCents,
                display: money(service.revenueCents),
                detail: t("business.reports.timesDone", {
                  count: formatCount(service.count, locale),
                }),
              }))}
            />
          </If>
        </Card>
      </View>
    );
  };

  const more = () => (
    <View>
      <SectionTitle>{t("business.reports.more")}</SectionTitle>
      <Card>
        <Row
          testID="open-team-report"
          title={t("business.reports.team")}
          subtitle={t("business.reports.teamHint")}
          onPress={() => view.set("team")}
        />
        <Divider />
        <Row
          testID="open-finance-reports"
          title={t("business.finance.title")}
          subtitle={t("business.finance.row")}
          onPress={() => nav.push({ kind: "business.finance" })}
        />
        <If when={access()?.clients}>
          <Divider />
          <Row
            testID="open-at-risk-report"
            title={t("business.atRisk.title")}
            onPress={() => nav.push({ kind: "business.atRisk" })}
          />
        </If>
        <If when={access()?.commerce}>
          <Divider />
          <Row
            testID="open-commissions"
            title={t("business.commissions.title")}
            onPress={() => nav.push({ kind: "business.commissions" })}
          />
          <Divider />
          <Row
            testID="open-profitability"
            title={t("business.profit.title")}
            onPress={() => nav.push({ kind: "business.profitability" })}
          />
        </If>
        <If when={report()?.businessOverview?.lowStockProducts && access()?.readInventory}>
          <Divider />
          <Row
            testID="open-low-stock"
            title={t("business.reports.lowStock", {
              count: String(report()?.businessOverview?.lowStockProducts ?? 0),
            })}
            onPress={() => nav.push({ kind: "business.inventory", lowStock: true })}
          />
        </If>
      </Card>
      <Text class="px-1 pt-3 text-xs text-muted-foreground">
        {t("business.reports.exportsOnWeb")}
      </Text>
    </View>
  );

  const staffChart = () => {
    const now = report();
    if (!now) return null;
    return (
      <View>
        <SectionTitle>{t("business.reports.revenueByStaff")}</SectionTitle>
        <Card>
          <If when={now.perStaff.length} else={<Row title={t("business.reports.noStaff")} />}>
            <HBars
              testID="staff-chart"
              rows={[...now.perStaff]
                .sort((a, b) => b.revenueCents - a.revenueCents)
                .map((staff) => ({
                  key: staff.staffId,
                  label: staff.displayName,
                  value: staff.revenueCents,
                  display: money(staff.revenueCents),
                }))}
            />
          </If>
        </Card>
      </View>
    );
  };

  const staff = () => {
    const now = report();
    if (!now) return null;
    const locale = displayLocale();
    const then = new Map(before()?.perStaff.map((s) => [s.staffId, s]) ?? []);
    return (
      <View class="gap-3 pt-4">
        <Each of={[...now.perStaff].sort((a, b) => b.revenueCents - a.revenueCents)}>
          {(member) => (
            <Card class="gap-3 p-4">
              <View class="flex-row items-center justify-between">
                <Text class="flex-1 text-base font-semibold text-foreground">
                  {member().displayName}
                </Text>
                <Text class="text-base font-semibold text-foreground">
                  {money(member().revenueCents)}
                </Text>
              </View>
              <KpiGrid>
                <Kpi
                  label={t("business.reports.appointments")}
                  value={formatCount(member().appointments, locale)}
                  now={member().appointments}
                  before={before() ? (then.get(member().staffId)?.appointments ?? 0) : undefined}
                />
                <Kpi
                  label={t("business.reports.noShows")}
                  value={formatPercent(member().noShowRate, locale)}
                  inverse
                  now={member().noShowRate}
                  before={before() ? (then.get(member().staffId)?.noShowRate ?? null) : undefined}
                />
              </KpiGrid>
              <If when={member().occupancy}>
                {(occupancy) => (
                  <Text class="text-sm text-muted-foreground">
                    {t("business.reports.staffOccupancy", {
                      rate: formatPercent(occupancy().occupancyRate, locale),
                      hours: formatCount(Math.round(occupancy().completedMinutes / 60), locale),
                    })}
                  </Text>
                )}
              </If>
              <If when={access()?.commerce}>
                <Row
                  testID={`staff-commission-${member().staffId}`}
                  title={t("business.reports.seeCommissions")}
                  onPress={() =>
                    nav.push({
                      kind: "business.commission",
                      staffId: member().staffId,
                      name: member().displayName,
                    })
                  }
                />
              </If>
            </Card>
          )}
        </Each>
      </View>
    );
  };

  const render = (section: Section) => {
    switch (section) {
      case "period":
        return (
          <View class="gap-3">
            <PeriodPicker period={period()} today={today()} onChange={(p) => period.set(p)} />
            <Segmented<ReportView>
              options={[
                { value: "overview", label: t("business.reports.overview") },
                { value: "team", label: t("business.reports.team") },
              ]}
              value={view()}
              onChange={(v) => view.set(v)}
            />
            <If when={problem()}>
              <Notice
                text={
                  problem() === "order" ? t("business.period.order") : t("business.period.tooLong")
                }
              />
            </If>
            <If when={!problem()}>
              <If when={current.error() && !current()}>
                <ErrorState error={current.error()} onRetry={refresh} />
              </If>
              <If when={!current() && !current.error()}>
                <Loading />
              </If>
            </If>
          </View>
        );
      // Each section is a binding: it draws again when the report it reads changes.
      case "kpis":
        return <View class="pt-3">{kpis()}</View>;
      case "chart":
        return <View>{chart()}</View>;
      case "trend":
        return <View>{trendChart()}</View>;
      case "services":
        return <View>{services()}</View>;
      case "more":
        return more();
      case "staffChart":
        return <View>{staffChart()}</View>;
      case "staff":
        return <View>{staff()}</View>;
    }
  };

  return (
    <Page testID="business-reports" title={t("business.reports.title")}>
      <If
        when={canSee()}
        else={
          <If when={access()} else={<Loading />}>
            <EmptyState
              title={t("business.noAccessTitle")}
              message={t("business.reports.noAccess")}
            />
          </If>
        }
      >
        <List
          testID="reports-list"
          each={sections()}
          keyExtractor={(section) => section}
          estimatedItemSize={240}
          refreshing={current.loading() && current() !== undefined}
          onRefresh={refresh}
          style={{ flex: 1 }}
          contentClass="p-4 pb-12"
        >
          {(section) => <View>{render(section())}</View>}
        </List>
      </If>
    </Page>
  );
}
