import type { ReportReceivableRow } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { DownloadIcon } from "~/components/ui/icons";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { adminStaffQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { addDaysLocal, formatDateWithYear, formatMoney } from "~/lib/format";
import { downloadCsv } from "../commerce/csv";
import { FinancialBreakdown } from "../commerce/financial-breakdowns";
import { paymentMethodName } from "../commerce/payment-method";
import { ReportSection } from "./report-ui";
import {
  discountsCsv,
  fiscalCsv,
  receivablesCsv,
  staffMethodsCsv,
  tipsCsv,
  vatRate,
} from "./finance-logic";

type Filters = { from: string; to: string; staffId?: string };

/**
 * Fiscal (VAT), tips, discounts and receivables for a date range. The fiscal report covers the
 * whole salon; the others can be limited to one professional.
 */
export function FinancialReports({
  initial,
  hideFilters = false,
}: {
  initial: Filters;
  /** The page's shared filter bar drives the period instead (Reports → Financial). */
  hideFilters?: boolean;
}) {
  const { t } = useI18n();
  const staff = useQuery(adminStaffQuery);
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [professional, setProfessional] = useState(initial.staffId ?? "");
  const [filters, setFilters] = useState<Filters>(initial);
  return (
    <div className="space-y-3">
      <form
        hidden={hideFilters}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setFilters({ from, to, ...(professional ? { staffId: professional } : {}) });
        }}
      >
        <TextField
          label={t("reports.fin.from")}
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          required
        />
        <TextField
          label={t("reports.fin.to")}
          type="date"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          required
        />
        <SelectField
          label={t("reports.fin.staff")}
          value={professional}
          options={[
            { value: "", label: t("reports.fin.allStaff") },
            ...(staff.data ?? []).map((m) => ({ value: m.id, label: m.displayName })),
          ]}
          onChange={setProfessional}
        />
        <Button type="submit">{t("reports.fin.show")}</Button>
      </form>
      <div id="report-fiscal">
        <FiscalReport filters={filters} />
      </div>
      <div id="report-staff-methods">
        <StaffMethodsReport filters={filters} />
      </div>
      <div id="report-tips">
        <TipsReport filters={filters} />
      </div>
      <div id="report-discounts">
        <DiscountsReport filters={filters} />
      </div>
      <div id="report-receivables">
        <ReceivablesReport filters={filters} />
      </div>
    </div>
  );
}

function Loading<T>({
  query,
  children,
}: {
  query: { isPending: boolean; isError: boolean; error: unknown; data?: T; refetch: () => void };
  children: (data: T) => React.ReactNode;
}) {
  if (query.isPending) return <Skeleton className="h-32" />;
  if (query.isError || query.data === undefined)
    return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return <>{children(query.data)}</>;
}

function ExportButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button variant="secondary" onClick={onClick}>
      <DownloadIcon />
      {label}
    </Button>
  );
}

export function FiscalReport({ filters }: { filters: Filters }) {
  const { t, locale } = useI18n();
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const range = { from: filters.from, to: filters.to };
  const query = useQuery({
    queryKey: ["admin", "report", "fiscal", range],
    queryFn: () => api().admin.fiscalReport(range),
  });
  return (
    <Loading query={query}>
      {(report) => (
        <ReportSection
          title={t("reports.fiscal.title")}
          headline={report.rates.length ? money(report.totals.taxCents) : undefined}
          info={t("reports.fiscal.help")}
          empty={report.rates.length === 0}
          actions={
            report.source !== "none" && (
              <ExportButton
                label={t("reports.fiscal.export")}
                onClick={() =>
                  downloadCsv(fiscalCsv(report), `fiscal-vat-${report.from}-${report.to}.csv`)
                }
              />
            )
          }
        >
          <FinancialBreakdown
            bare
            headingLevel="h3"
            title={t("reports.fiscal.title")}
            basis=""
            empty={t("reports.fiscal.source.none")}
            labelColumn={t("reports.fiscal.rate")}
            columns={[
              t("reports.fiscal.base"),
              t("reports.fiscal.vat"),
              t("reports.fiscal.total"),
              t("reports.fiscal.documents"),
            ]}
            summary={
              report.source !== "none" && (
                <p className="text-sm text-muted">{t(`reports.fiscal.source.${report.source}`)}</p>
              )
            }
            rows={[
              ...report.rates.map((r) => ({
                key: String(r.taxBasisPoints),
                label: `${vatRate(r.taxBasisPoints)} %`,
                values: [
                  money(r.baseCents),
                  money(r.taxCents),
                  money(r.totalCents),
                  String(r.documents),
                ],
              })),
              ...(report.rates.length
                ? [
                    {
                      key: "total",
                      label: t("reports.fiscal.totalRow"),
                      values: [
                        money(report.totals.baseCents),
                        money(report.totals.taxCents),
                        money(report.totals.totalCents),
                        String(report.totals.documents),
                      ],
                    },
                  ]
                : []),
            ]}
          />
          {report.byKind.length > 0 && (
            <FinancialBreakdown
              headingLevel="h4"
              title={t("reports.fiscal.kind")}
              basis=""
              empty=""
              labelColumn={t("reports.fiscal.kind")}
              columns={[
                t("reports.fiscal.base"),
                t("reports.fiscal.vat"),
                t("reports.fiscal.total"),
                t("reports.fiscal.documents"),
              ]}
              rows={report.byKind.map((k) => ({
                key: k.kind,
                label: t(`reports.fiscal.kind.${k.kind}`),
                values: [
                  money(k.baseCents),
                  money(k.taxCents),
                  money(k.totalCents),
                  String(k.documents),
                ],
              }))}
            />
          )}
          {report.replacements > 0 && (
            <p className="text-sm text-muted">
              {t("reports.fiscal.replacements", { count: report.replacements })}
            </p>
          )}
        </ReportSection>
      )}
    </Loading>
  );
}

export function StaffMethodsReport({ filters }: { filters: Filters }) {
  const { t, locale } = useI18n();
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const query = useQuery({
    queryKey: ["admin", "report", "staff-methods", filters],
    queryFn: () => api().admin.staffMethodsReport(filters),
  });
  return (
    <Loading query={query}>
      {(report) => {
        const name = (method: (typeof report.methods)[number]) =>
          paymentMethodName(t, method.method, method.methodLabel);
        return (
          <ReportSection
            title={t("reports.staffMethods.title")}
            headline={report.rows.length ? money(report.totalCents) : undefined}
            info={t("reports.staffMethods.help")}
            empty={report.rows.length === 0}
            actions={
              <ExportButton
                label={t("reports.staffMethods.export")}
                onClick={() =>
                  downloadCsv(
                    staffMethodsCsv(report, name),
                    `income-by-method-${report.from}-${report.to}.csv`,
                  )
                }
              />
            }
          >
            <FinancialBreakdown
              bare
              headingLevel="h3"
              title={t("reports.staffMethods.title")}
              basis=""
              empty={t("reports.staffMethods.empty")}
              labelColumn={t("reports.fin.staff")}
              stackWhenNarrow
              columns={[...report.methods.map(name), t("reports.staffMethods.total")]}
              rows={[
                ...report.rows.map((row) => ({
                  key: row.staffId ?? "none",
                  label: row.displayName ?? t("reports.fin.noStaff"),
                  values: [...row.netCents, row.totalCents].map(money),
                })),
                ...(report.rows.length > 1
                  ? [
                      {
                        key: "total",
                        label: t("reports.staffMethods.total"),
                        values: [
                          ...report.methods.map((method) => method.netCents),
                          report.totalCents,
                        ].map(money),
                      },
                    ]
                  : []),
              ]}
            />
          </ReportSection>
        );
      }}
    </Loading>
  );
}

export function TipsReport({ filters }: { filters: Filters }) {
  const { t, locale } = useI18n();
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const query = useQuery({
    queryKey: ["admin", "report", "tips", filters],
    queryFn: () => api().admin.tipsReport(filters),
  });
  return (
    <Loading query={query}>
      {(report) => (
        <ReportSection
          title={t("reports.tips.title")}
          headline={report.rows.length ? money(report.totalCents) : undefined}
          info={t("reports.tips.help")}
          empty={report.rows.length === 0}
          actions={
            <ExportButton
              label={t("reports.tips.export")}
              onClick={() => downloadCsv(tipsCsv(report), `tips-${report.from}-${report.to}.csv`)}
            />
          }
        >
          <FinancialBreakdown
            bare
            headingLevel="h3"
            title={t("reports.tips.title")}
            basis=""
            empty={t("reports.tips.empty")}
            labelColumn={t("reports.fin.staff")}
            columns={[
              t("reports.tips.amount"),
              t("reports.tips.receipts"),
              t("reports.tips.average"),
            ]}
            rows={report.rows.map((r) => ({
              key: r.staffId ?? "none",
              label: r.displayName ?? t("reports.fin.noStaff"),
              values: [money(r.tipsCents), String(r.receipts), money(r.averageCents)],
            }))}
          />
        </ReportSection>
      )}
    </Loading>
  );
}

export function DiscountsReport({ filters }: { filters: Filters }) {
  const { t, locale } = useI18n();
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const query = useQuery({
    queryKey: ["admin", "report", "discounts", filters],
    queryFn: () => api().admin.discountsReport(filters),
  });
  const amountColumns = [t("reports.discounts.amount"), t("reports.discounts.receipts")];
  return (
    <Loading query={query}>
      {(report) => (
        <ReportSection
          title={t("reports.discounts.title")}
          headline={report.receipts > 0 ? money(report.totalCents) : undefined}
          info={t("reports.discounts.help")}
          empty={report.receipts === 0}
          actions={
            <ExportButton
              label={t("reports.discounts.export")}
              onClick={() =>
                downloadCsv(discountsCsv(report), `discounts-${report.from}-${report.to}.csv`)
              }
            />
          }
        >
          <FinancialBreakdown
            bare
            headingLevel="h3"
            title={t("reports.discounts.title")}
            basis=""
            empty={t("reports.discounts.empty")}
            labelColumn={t("reports.discounts.source")}
            columns={amountColumns}
            rows={report.bySource.map((r) => ({
              key: r.source,
              label: t(`reports.discounts.source.${r.source}`),
              values: [money(r.amountCents), String(r.count)],
            }))}
          />
          {report.byPromotion.length > 0 && (
            <FinancialBreakdown
              headingLevel="h4"
              title={t("reports.discounts.byPromotion")}
              basis=""
              empty=""
              labelColumn={t("reports.discounts.name")}
              columns={[t("reports.discounts.source"), ...amountColumns]}
              rows={report.byPromotion.map((r) => ({
                key: JSON.stringify([r.source, r.name, r.code]),
                label: r.code ? `${r.name} (${r.code})` : r.name,
                values: [
                  t(`reports.discounts.source.${r.source}`),
                  money(r.amountCents),
                  String(r.count),
                ],
              }))}
            />
          )}
          {report.byStaff.length > 0 && (
            <FinancialBreakdown
              headingLevel="h4"
              title={t("reports.discounts.byStaff")}
              basis=""
              empty=""
              labelColumn={t("reports.fin.staff")}
              columns={[t("reports.discounts.amount"), t("reports.discounts.lines")]}
              rows={report.byStaff.map((r) => ({
                key: r.staffId ?? "none",
                label: r.displayName ?? t("reports.fin.noStaff"),
                values: [money(r.amountCents), String(r.count)],
              }))}
            />
          )}
          {report.byItem.length > 0 && (
            <FinancialBreakdown
              headingLevel="h4"
              title={t("reports.discounts.byItem")}
              basis=""
              empty=""
              labelColumn={t("reports.discounts.item")}
              columns={[t("reports.discounts.amount"), t("reports.discounts.lines")]}
              rows={report.byItem.map((r) => ({
                key: JSON.stringify([r.kind, r.itemId, r.name]),
                label: r.name,
                values: [money(r.amountCents), String(r.count)],
              }))}
            />
          )}
        </ReportSection>
      )}
    </Loading>
  );
}

export function ReceivablesReport({ filters }: { filters: Filters }) {
  const { t, locale } = useI18n();
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  // Debts are aged, not dated: cover the year that ends on the chosen end date.
  const scope = {
    from: addDaysLocal(filters.to, -365),
    to: filters.to,
    ...(filters.staffId ? { staffId: filters.staffId } : {}),
  };
  const query = useQuery({
    queryKey: ["admin", "report", "receivables", scope],
    queryFn: () => api().admin.receivablesReport(scope),
  });
  const concept = (row: ReportReceivableRow) =>
    row.kind === "cancellation_fee"
      ? t(
          row.description === "no_show"
            ? "reports.receivables.fee.no_show"
            : "reports.receivables.fee.late_cancellation",
        )
      : row.description;
  return (
    <Loading query={query}>
      {(report) => (
        <ReportSection
          title={t("reports.receivables.title")}
          headline={report.rows.length ? money(report.totalCents) : undefined}
          info={t("reports.receivables.help")}
          empty={report.rows.length === 0}
          actions={
            <ExportButton
              label={t("reports.receivables.export")}
              onClick={() =>
                downloadCsv(receivablesCsv(report), `receivables-${report.from}-${report.to}.csv`)
              }
            />
          }
        >
          <FinancialBreakdown
            bare
            headingLevel="h3"
            title={t("reports.receivables.title")}
            basis=""
            empty={t("reports.receivables.empty")}
            labelColumn={t("reports.receivables.age")}
            columns={[t("reports.receivables.amount"), t("reports.discounts.lines")]}
            summary={
              report.unknownAmounts > 0 && (
                <p className="text-sm text-muted">
                  {t("reports.receivables.unknownCount", { count: report.unknownAmounts })}
                </p>
              )
            }
            rows={
              report.rows.length
                ? report.buckets.map((b) => ({
                    key: b.bucket,
                    label: t(`reports.receivables.bucket.${b.bucket}`),
                    values: [money(b.amountCents), String(b.items)],
                  }))
                : []
            }
          />
          {report.rows.length > 0 && (
            <FinancialBreakdown
              headingLevel="h4"
              title={t("reports.receivables.detail")}
              basis=""
              empty=""
              labelColumn={t("reports.receivables.client")}
              stackWhenNarrow={false}
              columns={[
                t("reports.receivables.date"),
                t("reports.receivables.concept"),
                t("reports.receivables.age"),
                t("reports.receivables.amount"),
              ]}
              rows={report.rows.map((r) => ({
                key: `${r.kind}:${r.id}`,
                label: r.clientName,
                values: [
                  formatDateWithYear(r.date, locale),
                  concept(r),
                  String(r.ageDays),
                  r.amountCents === null ? t("reports.receivables.unknown") : money(r.amountCents),
                ],
              }))}
            />
          )}
        </ReportSection>
      )}
    </Loading>
  );
}
