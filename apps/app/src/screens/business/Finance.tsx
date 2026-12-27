/**
 * Financial reports over a period, read only: tax by rate (base, tax, total and documents), income
 * by professional and payment method, tips by professional, discounts by source and promotion, and what is still to be collected by age.
 * "Copiar CSV" copies the report shown to paste it in a spreadsheet.
 */
import {
  type PaymentMethod,
  type ReceivableBucket,
  type ReportDiscountSource,
  type ReportDiscounts,
  type ReportFiscal,
  type ReportReceivables,
  type ReportStaffMethods,
  type ReportTips,
  TAX_NAMES,
  type TaxRegime,
} from "@sob/contracts";
import { Clipboard, resource, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { dateIn, formatDay, formatMoney } from "../../format";
import { useNav } from "../../nav";
import {
  Card,
  Divider,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  Row,
  SectionTitle,
  HeaderActions,
} from "../../ui/kit";
import { Chip } from "../booking/parts";
import { methodLabel } from "../money/method";
import { discountsCsv, fiscalCsv, receivablesCsv, staffMethodsCsv, tipsCsv } from "./finance-csv";
import { formatCount, HeaderButton, Kpi, KpiGrid, Notice, Page, PeriodPicker } from "./parts";
import { type Period, presetRange, rangeProblem } from "./period";

export type FinanceTab = "tax" | "income" | "tips" | "discounts" | "receivables";

type Loaded =
  | { tab: "tax"; report: ReportFiscal }
  | { tab: "income"; report: ReportStaffMethods }
  | { tab: "tips"; report: ReportTips }
  | { tab: "discounts"; report: ReportDiscounts }
  | { tab: "receivables"; report: ReportReceivables };

const money = (cents: number) => formatMoney(cents, "EUR", displayLocale());
const rate = (basisPoints: number) =>
  new Intl.NumberFormat(displayLocale(), { maximumFractionDigits: 2 }).format(basisPoints / 100);

const BUCKETS: Record<ReceivableBucket, () => string> = {
  "0_30": () => t("business.finance.bucket.0_30"),
  "31_60": () => t("business.finance.bucket.31_60"),
  "61_90": () => t("business.finance.bucket.61_90"),
  over_90: () => t("business.finance.bucket.over_90"),
};

const SOURCES: Record<ReportDiscountSource, () => string> = {
  manual: () => t("business.finance.source.manual"),
  promotion: () => t("business.finance.source.promotion"),
  code: () => t("business.finance.source.code"),
  points: () => t("business.finance.source.points"),
  membership: () => t("business.finance.source.membership"),
};

export function Finance(props: { tab?: FinanceTab }) {
  const nav = useNav();
  const today = () => dateIn(new Date(), timeZone());
  const period = signal<Period>({ kind: "month", ...presetRange("month", today()) });
  const tab = signal<FinanceTab>(props.tab ?? "tax");
  const copied = signal<{ text: string; tone: "success" | "danger" } | null>(null);
  const canSee = () => permissions()?.financialReports === true;
  const canReceivables = () =>
    canSee() && permissions()?.commerce === true && permissions()?.clients === true;
  const problem = () => rangeProblem(period());

  // The tax's name (IGIC in the Canary Islands, IPSI in Ceuta and Melilla); IVA if unknown.
  const regime = resource(
    () => (canSee() ? 1 : null),
    () =>
      requireApi()
        .admin.settings.get()
        .then((settings) => settings.taxRegime)
        .catch((): TaxRegime => "iva"),
  );
  const taxName = () => TAX_NAMES[regime() ?? "iva"];

  const data = resource(
    () => (canSee() && !problem() ? { tab: tab(), from: period().from, to: period().to } : null),
    async (query): Promise<Loaded> => {
      const api = requireApi().admin;
      const range = { from: query.from, to: query.to };
      switch (query.tab) {
        case "tax":
          return { tab: "tax", report: await api.fiscalReport(range) };
        case "income":
          return { tab: "income", report: await api.staffMethodsReport(range) };
        case "tips":
          return { tab: "tips", report: await api.tipsReport(range) };
        case "discounts":
          return { tab: "discounts", report: await api.discountsReport(range) };
        case "receivables":
          return { tab: "receivables", report: await api.receivablesReport(range) };
      }
    },
  );
  const tabs = (): { value: FinanceTab; label: string }[] => [
    { value: "tax", label: taxName() },
    { value: "income", label: t("business.finance.income") },
    { value: "tips", label: t("business.finance.tips") },
    { value: "discounts", label: t("business.finance.discounts") },
    ...(canReceivables()
      ? [{ value: "receivables" as const, label: t("business.finance.receivables") }]
      : []),
  ];
  /** The report of the tab shown, never the one still on screen from another tab. */
  const shown = () => {
    const current = data();
    return current && current.tab === tab() ? current : null;
  };

  async function copy() {
    const current = shown();
    if (!current) return;
    const text =
      current.tab === "tax"
        ? fiscalCsv(current.report)
        : current.tab === "income"
          ? staffMethodsCsv(current.report, t("business.finance.noStaff"), incomeMethod)
          : current.tab === "tips"
            ? tipsCsv(current.report, t("business.finance.noStaff"))
            : current.tab === "discounts"
              ? discountsCsv(current.report)
              : receivablesCsv(current.report);
    try {
      const result = await Clipboard.writeText(text);
      if (result === "failed") throw new Error("Clipboard");
      Haptics.notification("success");
      copied.set({ text: t("business.finance.copied"), tone: "success" });
    } catch (error) {
      copied.set({ text: failureText(error), tone: "danger" });
    }
  }

  return (
    <Page
      testID="business-finance"
      title={t("business.finance.title")}
      headerRight={
        <HeaderActions when={shown()}>
          <HeaderButton
            testID="finance-copy-csv"
            label={t("business.finance.copyCsv")}
            onPress={() => void copy()}
          />
        </HeaderActions>
      }
    >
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
        <Scroll class="flex-1" contentClass="gap-3 p-4 pb-12">
          <PeriodPicker
            period={period()}
            today={today()}
            onChange={(next) => {
              copied.set(null);
              period.set(next);
            }}
          />
          <View class="flex-row flex-wrap gap-2" role="radiogroup">
            <Each of={tabs()}>
              {(option) => (
                <Chip
                  testID={`finance-tab-${option().value}`}
                  selected={tab() === option().value}
                  onPress={() => {
                    copied.set(null);
                    tab.set(option().value);
                  }}
                >
                  <Text
                    class={`text-sm ${tab() === option().value ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                  >
                    {option().label}
                  </Text>
                </Chip>
              )}
            </Each>
          </View>
          <If when={copied()}>
            {(message) => <Notice tone={message().tone} text={message().text} />}
          </If>
          <If when={problem()}>
            <Notice
              text={
                problem() === "order" ? t("business.period.order") : t("business.period.tooLong")
              }
            />
          </If>
          <If when={!problem()}>
            <If
              when={shown()}
              else={
                <If when={data.error()} else={<Loading />}>
                  <ErrorState error={data.error()} onRetry={data.refetch} />
                </If>
              }
            >
              {(loaded) => (
                <View>
                  <If when={loaded().tab === "tax" ? loaded().report : null}>
                    {(report) => <TaxReport report={report() as ReportFiscal} name={taxName()} />}
                  </If>
                  <If when={loaded().tab === "income" ? loaded().report : null}>
                    {(report) => <IncomeReport report={report() as ReportStaffMethods} />}
                  </If>
                  <If when={loaded().tab === "tips" ? loaded().report : null}>
                    {(report) => <TipsReport report={report() as ReportTips} />}
                  </If>
                  <If when={loaded().tab === "discounts" ? loaded().report : null}>
                    {(report) => <DiscountsReport report={report() as ReportDiscounts} />}
                  </If>
                  <If when={loaded().tab === "receivables" ? loaded().report : null}>
                    {(report) => (
                      <ReceivablesReport
                        report={report() as ReportReceivables}
                        onClient={(id) => nav.push({ kind: "client", id })}
                      />
                    )}
                  </If>
                </View>
              )}
            </If>
          </If>
        </Scroll>
      </If>
    </Page>
  );
}

function TaxReport(props: { report: ReportFiscal; name: string }) {
  const locale = () => displayLocale();
  return (
    <View class="gap-3">
      <KpiGrid>
        <Kpi
          testID="finance-tax-base"
          label={t("business.finance.base")}
          value={money(props.report.totals.baseCents)}
        />
        <Kpi
          testID="finance-tax-tax"
          label={t("business.finance.taxAmount", { tax: props.name })}
          value={money(props.report.totals.taxCents)}
        />
      </KpiGrid>
      <If
        when={props.report.rates.length > 0}
        else={<EmptyState title={t("business.finance.empty")} />}
      >
        <SectionTitle>{t("business.finance.byRate", { tax: props.name })}</SectionTitle>
        <Card>
          <Each of={props.report.rates}>
            {(line, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  testID={`finance-rate-${line().taxBasisPoints}`}
                  title={t("business.finance.rate", {
                    tax: props.name,
                    rate: rate(line().taxBasisPoints),
                  })}
                  subtitle={t("business.finance.rateDetail", {
                    base: money(line().baseCents),
                    tax: money(line().taxCents),
                    count: formatCount(line().documents, locale()),
                  })}
                  trailing={
                    <Text class="text-base font-semibold text-foreground">
                      {money(line().totalCents)}
                    </Text>
                  }
                />
              </View>
            )}
          </Each>
          <Divider />
          <Row
            title={t("business.finance.total")}
            subtitle={t("business.finance.documents", {
              count: formatCount(props.report.totals.documents, locale()),
            })}
            trailing={
              <Text class="text-base font-semibold text-foreground">
                {money(props.report.totals.totalCents)}
              </Text>
            }
          />
        </Card>
      </If>
      <Text class="px-1 text-xs text-muted-foreground">
        {t(`business.finance.sourceNote.${props.report.source}`)}
      </Text>
      <If when={props.report.replacements > 0}>
        <Text class="px-1 text-xs text-muted-foreground">
          {t("business.finance.replacements", {
            count: formatCount(props.report.replacements, locale()),
          })}
        </Text>
      </If>
    </View>
  );
}

function incomeMethod(method: ReportStaffMethods["methods"][number]): string {
  return methodLabel(method.method as PaymentMethod, method.methodLabel);
}

/** What each professional brought in, split by how it was paid. */
function IncomeReport(props: { report: ReportStaffMethods }) {
  /** "Cash 40.00 € · Bizum 50.00 €", without the methods that brought nothing. */
  const split = (row: ReportStaffMethods["rows"][number]) =>
    props.report.methods
      .flatMap((method, index) => {
        const cents = row.netCents[index] ?? 0;
        return cents === 0 ? [] : [`${incomeMethod(method)} ${money(cents)}`];
      })
      .join(" · ");
  return (
    <View class="gap-3">
      <KpiGrid>
        <Kpi
          testID="finance-income-total"
          label={t("business.finance.incomeTotal")}
          value={money(props.report.totalCents)}
        />
      </KpiGrid>
      <If
        when={props.report.rows.length > 0}
        else={<EmptyState title={t("business.finance.empty")} />}
      >
        <SectionTitle>{t("business.finance.byStaff")}</SectionTitle>
        <Card>
          <Each of={props.report.rows}>
            {(row, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  title={row().displayName ?? t("business.finance.noStaff")}
                  subtitle={split(row())}
                  trailing={
                    <Text class="text-base font-semibold text-foreground">
                      {money(row().totalCents)}
                    </Text>
                  }
                />
              </View>
            )}
          </Each>
        </Card>
        <SectionTitle>{t("business.finance.byMethod")}</SectionTitle>
        <Card>
          <Each of={props.report.methods}>
            {(method, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  title={incomeMethod(method())}
                  trailing={
                    <Text class="text-base font-semibold text-foreground">
                      {money(method().netCents)}
                    </Text>
                  }
                />
              </View>
            )}
          </Each>
        </Card>
      </If>
    </View>
  );
}

function TipsReport(props: { report: ReportTips }) {
  return (
    <View class="gap-3">
      <KpiGrid>
        <Kpi
          testID="finance-tips-total"
          label={t("business.finance.tips")}
          value={money(props.report.totalCents)}
        />
        <Kpi
          label={t("business.finance.tipReceipts")}
          value={formatCount(props.report.receipts, displayLocale())}
        />
      </KpiGrid>
      <If
        when={props.report.rows.length > 0}
        else={<EmptyState title={t("business.finance.empty")} />}
      >
        <SectionTitle>{t("business.finance.byStaff")}</SectionTitle>
        <Card>
          <Each of={props.report.rows}>
            {(row, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  title={row().displayName ?? t("business.finance.noStaff")}
                  subtitle={t("business.finance.tipDetail", {
                    count: formatCount(row().receipts, displayLocale()),
                    average: money(row().averageCents),
                  })}
                  trailing={
                    <Text class="text-base font-semibold text-foreground">
                      {money(row().tipsCents)}
                    </Text>
                  }
                />
              </View>
            )}
          </Each>
        </Card>
      </If>
    </View>
  );
}

function DiscountsReport(props: { report: ReportDiscounts }) {
  const count = (value: number) => formatCount(value, displayLocale());
  return (
    <View class="gap-3">
      <KpiGrid>
        <Kpi
          testID="finance-discounts-total"
          label={t("business.finance.discounts")}
          value={money(props.report.totalCents)}
        />
        <Kpi label={t("business.finance.discountReceipts")} value={count(props.report.receipts)} />
      </KpiGrid>
      <If
        when={props.report.bySource.length > 0}
        else={<EmptyState title={t("business.finance.empty")} />}
      >
        <SectionTitle>{t("business.finance.bySource")}</SectionTitle>
        <Card>
          <Each of={props.report.bySource}>
            {(row, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  title={SOURCES[row().source]()}
                  subtitle={t("business.finance.times", { count: count(row().count) })}
                  trailing={
                    <Text class="text-base font-semibold text-foreground">
                      {money(row().amountCents)}
                    </Text>
                  }
                />
              </View>
            )}
          </Each>
        </Card>
        <If when={props.report.byPromotion.length > 0}>
          <SectionTitle>{t("business.finance.byPromotion")}</SectionTitle>
          <Card>
            <Each of={props.report.byPromotion}>
              {(row, index) => (
                <View>
                  <If when={index() > 0}>
                    <Divider />
                  </If>
                  <Row
                    title={row().code ? `${row().name} · ${row().code}` : row().name}
                    subtitle={t("business.finance.times", { count: count(row().count) })}
                    trailing={
                      <Text class="text-base font-semibold text-foreground">
                        {money(row().amountCents)}
                      </Text>
                    }
                  />
                </View>
              )}
            </Each>
          </Card>
        </If>
        <If when={props.report.byStaff.length > 0}>
          <SectionTitle>{t("business.finance.byStaff")}</SectionTitle>
          <Card>
            <Each of={props.report.byStaff}>
              {(row, index) => (
                <View>
                  <If when={index() > 0}>
                    <Divider />
                  </If>
                  <Row
                    title={row().displayName ?? t("business.finance.noStaff")}
                    subtitle={t("business.finance.times", { count: count(row().count) })}
                    trailing={
                      <Text class="text-base font-semibold text-foreground">
                        {money(row().amountCents)}
                      </Text>
                    }
                  />
                </View>
              )}
            </Each>
          </Card>
        </If>
      </If>
    </View>
  );
}

function ReceivablesReport(props: { report: ReportReceivables; onClient: (id: string) => void }) {
  const count = (value: number) => formatCount(value, displayLocale());
  return (
    <View class="gap-3">
      <KpiGrid>
        <Kpi
          testID="finance-receivables-total"
          label={t("business.finance.receivables")}
          value={money(props.report.totalCents)}
          hint={
            props.report.unknownAmounts > 0
              ? t("business.finance.unknownAmounts", { count: count(props.report.unknownAmounts) })
              : undefined
          }
        />
      </KpiGrid>
      <SectionTitle>{t("business.finance.byAge")}</SectionTitle>
      <Card>
        <Each of={props.report.buckets}>
          {(bucket, index) => (
            <View>
              <If when={index() > 0}>
                <Divider />
              </If>
              <Row
                testID={`finance-bucket-${bucket().bucket}`}
                title={BUCKETS[bucket().bucket]()}
                subtitle={t("business.finance.items", { count: count(bucket().items) })}
                trailing={
                  <Text class="text-base font-semibold text-foreground">
                    {money(bucket().amountCents)}
                  </Text>
                }
              />
            </View>
          )}
        </Each>
      </Card>
      <If
        when={props.report.rows.length > 0}
        else={<EmptyState title={t("business.finance.nothingPending")} />}
      >
        <SectionTitle>{t("business.finance.pendingList")}</SectionTitle>
        <Card>
          <Each of={props.report.rows}>
            {(row, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  testID={`finance-receivable-${row().id}`}
                  title={row().clientName}
                  subtitle={[
                    row().kind === "cancellation_fee"
                      ? t("business.finance.cancellationFee")
                      : row().description,
                    formatDay(row().date, displayLocale()),
                    t("business.finance.age", { count: count(row().ageDays) }),
                  ].join(" · ")}
                  trailing={
                    <Text class="text-base font-semibold text-foreground">
                      {row().amountCents === null
                        ? t("business.finance.priceUnknown")
                        : money(row().amountCents ?? 0)}
                    </Text>
                  }
                  onPress={() => props.onClient(row().clientId)}
                />
              </View>
            )}
          </Each>
        </Card>
      </If>
    </View>
  );
}
