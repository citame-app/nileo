/**
 * Profitability over a period: what was sold and collected, refunds, taxes, tips, what the products
 * cost, how it was paid, and each settled appointment's margin. Direct costs per appointment and
 * the CSV exports are edited and downloaded on the web.
 */
import type { AppointmentProfitabilityRow } from "@sob/contracts";
import { computed, List, resource, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { dateIn, formatDateTime, formatMoney, sentenceCase } from "../../format";
import {
  Card,
  Divider,
  EmptyState,
  ErrorState,
  Loading,
  Pill,
  Row,
  SectionTitle,
} from "../../ui/kit";
import { HBars, Kpi, KpiGrid, Notice, Page, PeriodPicker } from "./parts";
import { type Period, presetRange, previousRange, rangeProblem } from "./period";

const FAMILY_KEYS = [
  "service",
  "product",
  "custom",
  "gift_card",
  "package_purchase",
  "membership_period",
  "other",
  "unallocated",
] as const;

type Section =
  "period" | "totals" | "methods" | "families" | "marginTitle" | AppointmentProfitabilityRow;

export function Profitability() {
  const today = () => dateIn(new Date(), timeZone());
  const period = signal<Period>({ kind: "month", ...presetRange("month", today()) });
  const page = signal(1);
  const canSee = () => permissions()?.commerce === true && permissions()?.financialReports === true;
  const canCosts = () => canSee() && permissions()?.readCosts === true;
  const problem = () => rangeProblem(period());
  const range = () => (canSee() && !problem() ? { from: period().from, to: period().to } : null);

  const sales = resource(range, (query) => requireApi().accounting.sales(query));
  const previous = resource(
    () => (range() ? previousRange(period()) : null),
    (query) =>
      requireApi()
        .accounting.sales(query)
        .catch(() => null),
  );

  let collected: AppointmentProfitabilityRow[] = [];
  const margins = resource(
    () => (canCosts() && range() ? { ...period(), page: page() } : null),
    async (query) => {
      const result = await requireApi().accounting.appointmentProfitability({
        from: query.from,
        to: query.to,
        page: query.page,
      });
      collected = query.page === 1 ? result.rows : [...collected, ...result.rows];
      return { ...result, rows: collected };
    },
  );
  const hasMore = computed(() => {
    const current = margins();
    return current
      ? current.pagination.page * current.pagination.pageSize < current.pagination.total
      : false;
  });

  function refresh() {
    void sales.refetch();
    void previous.refetch();
    if (page() === 1) void margins.refetch();
    else page.set(1);
  }

  const money = (cents: number) => formatMoney(cents, "EUR", displayLocale());

  const sections = computed((): Section[] => {
    if (!sales()) return ["period"];
    const base: Section[] = ["period", "totals", "methods", "families"];
    if (!canCosts()) return base;
    return [...base, "marginTitle", ...(margins()?.rows ?? [])];
  });

  const familyLabel = (family: (typeof FAMILY_KEYS)[number]) =>
    t(`business.profit.family.${family}`);

  const totals = () => {
    const now = sales();
    if (!now) return null;
    const then = previous();
    return (
      <View class="gap-3 pt-3">
        <KpiGrid>
          <Kpi
            testID="profit-net"
            label={t("business.profit.net")}
            value={money(now.netCollectedCents)}
            now={now.netCollectedCents}
            before={then?.netCollectedCents}
          />
          <Kpi
            testID="profit-sold"
            label={t("business.profit.sold")}
            value={money(now.soldCents)}
            now={now.soldCents}
            before={then?.soldCents}
          />
        </KpiGrid>
        <Card>
          <Row
            title={t("business.profit.collected")}
            trailing={<Amount text={money(now.collectedCents)} />}
          />
          <Divider />
          <Row
            title={t("business.profit.refunded")}
            trailing={<Amount text={money(now.refundedCents)} />}
          />
          <Divider />
          <Row
            title={t("business.profit.tax")}
            trailing={<Amount text={money(now.includedTaxCents)} />}
          />
          <Divider />
          <Row
            title={t("business.profit.tips")}
            trailing={<Amount text={money(now.tipsCents)} />}
          />
          <If when={canCosts()}>
            <Divider />
            <Row
              title={t("business.profit.productCost")}
              subtitle={
                now.unknownCostLines
                  ? t("business.profit.unknownCost", { count: String(now.unknownCostLines) })
                  : undefined
              }
              trailing={<Amount text={money(now.productCostCents)} />}
            />
          </If>
        </Card>
      </View>
    );
  };

  const methods = () => {
    const now = sales();
    if (!now?.methods.length) return null;
    return (
      <View>
        <SectionTitle>{t("business.profit.methods")}</SectionTitle>
        <Card>
          <HBars
            rows={now.methods.map((method) => ({
              key: method.method,
              label: methodLabel(method.method),
              value: method.collectedCents,
              display: money(method.collectedCents - method.refundedCents),
              detail: method.refundedCents
                ? t("business.profit.methodRefunds", { amount: money(method.refundedCents) })
                : undefined,
            }))}
          />
        </Card>
      </View>
    );
  };

  const families = () => {
    const now = sales();
    const rows = (now?.settledByFamily ?? []).filter((row) => row.amountCents !== 0);
    if (!rows.length) return null;
    return (
      <View>
        <SectionTitle>{t("business.profit.byFamily")}</SectionTitle>
        <Card>
          <HBars
            rows={rows.map((row) => ({
              key: row.family,
              label: familyLabel(row.family),
              value: Math.max(0, row.amountCents),
              display: money(row.amountCents),
            }))}
          />
        </Card>
      </View>
    );
  };

  const render = (section: Section) => {
    if (typeof section !== "string") return <MarginRow row={section} money={money} />;
    switch (section) {
      case "period":
        return (
          <View class="gap-3">
            <PeriodPicker
              period={period()}
              today={today()}
              onChange={(p) => {
                page.set(1);
                period.set(p);
              }}
            />
            <If when={problem()}>
              <Notice
                text={
                  problem() === "order" ? t("business.period.order") : t("business.period.tooLong")
                }
              />
            </If>
            <If when={!problem() && sales.error() && !sales()}>
              <ErrorState error={sales.error()} onRetry={refresh} />
            </If>
            <If when={!problem() && !sales() && !sales.error()}>
              <Loading />
            </If>
          </View>
        );
      case "totals":
        return <View>{totals()}</View>;
      case "methods":
        return <View>{methods()}</View>;
      case "families":
        return <View>{families()}</View>;
      case "marginTitle":
        return (
          <View>
            <SectionTitle>{t("business.profit.margins")}</SectionTitle>
            <If when={margins.error() && !margins()}>
              <ErrorState error={margins.error()} onRetry={() => void margins.refetch()} />
            </If>
            <If when={margins() && !margins()?.rows.length}>
              <Card>
                <Row title={t("business.profit.noMargins")} />
              </Card>
            </If>
            <If when={!margins() && !margins.error()}>
              <Loading />
            </If>
          </View>
        );
    }
  };

  return (
    <Page testID="business-profitability" title={t("business.profit.title")}>
      <If
        when={canSee()}
        else={
          <If when={permissions()} else={<Loading />}>
            <EmptyState
              title={t("business.noAccessTitle")}
              message={t("business.reports.noAccess")}
            />
          </If>
        }
      >
        <List
          testID="profit-list"
          each={sections()}
          keyExtractor={(section) =>
            typeof section === "string" ? section : section.appointmentId
          }
          estimatedItemSize={120}
          refreshing={sales.loading() && sales() !== undefined}
          onRefresh={refresh}
          onLoadMore={() => {
            if (hasMore() && !margins.loading()) page.set(page() + 1);
          }}
          style={{ flex: 1 }}
          contentClass="p-4 pb-12"
          footer={() => (
            <View class="gap-2 pt-4">
              <If when={hasMore()}>
                <Button
                  onPress={() => page.set(page() + 1)}
                  class="min-h-12 items-center justify-center rounded-full border border-input px-5 active:bg-muted"
                >
                  <Text class="text-sm font-semibold text-accent-text">{t("common.more")}</Text>
                </Button>
              </If>
              <Text class="px-1 text-xs text-muted-foreground">{t("business.profit.webOnly")}</Text>
            </View>
          )}
        >
          {(section) => <View>{render(section())}</View>}
        </List>
      </If>
    </Page>
  );
}

function Amount(props: { text: string }) {
  return <Text class="text-base font-semibold text-foreground">{props.text}</Text>;
}

function methodLabel(method: string): string {
  switch (method) {
    case "cash":
      return t("business.profit.method.cash");
    case "external_card":
      return t("business.profit.method.card");
    case "online_card":
      return t("business.profit.method.onlineCard");
    case "online_bizum":
      return "Bizum";
    case "gift_card":
      return t("business.profit.method.giftCard");
    case "package":
      return t("business.profit.method.package");
    case "membership":
      return t("business.profit.method.membership");
    case "chain":
      return t("business.profit.method.chain");
    default:
      return method;
  }
}

function MarginRow(props: { row: AppointmentProfitabilityRow; money: (cents: number) => string }) {
  const row = props.row;
  const reason = () => {
    switch (row.reviewReason) {
      case "missing_costs":
        return t("business.profit.reason.missing_costs");
      case "refund_review":
        return t("business.profit.reason.refund_review");
      case "unallocated_receipt":
        return t("business.profit.reason.unallocated_receipt");
      default:
        return null;
    }
  };
  return (
    <View
      testID={`margin-${row.appointmentId}`}
      class="mb-2 gap-1 rounded-(--radius-xl) border border-border bg-card p-4"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="flex-1 text-sm text-muted-foreground">
          {sentenceCase(formatDateTime(row.startsAt, displayLocale(), timeZone()))}
          {row.staffName ? ` · ${row.staffName}` : ""}
        </Text>
        <Text
          class={`text-base font-semibold ${row.marginCents !== null && row.marginCents < 0 ? "text-danger-fg" : "text-foreground"}`}
        >
          {row.marginCents === null ? "–" : props.money(row.marginCents)}
        </Text>
      </View>
      <Text class="text-sm text-foreground">
        {t("business.profit.marginLine", {
          sales: row.netSalesCents === null ? "–" : props.money(row.netSalesCents),
          products: props.money(row.productCostCents),
          commission: props.money(row.commissionCents),
        })}
      </Text>
      <If when={reason()}>
        <Pill label={reason() ?? ""} tone="warning" />
      </If>
    </View>
  );
}
