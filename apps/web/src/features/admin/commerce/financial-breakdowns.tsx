import type {
  PromotionCollection,
  RevenueForecast,
  SalesFamilyTotal,
  SettledSaleItem,
} from "@sob/contracts";
import { type ReactNode, useId, useState } from "react";
import { Button } from "~/components/ui/button";
import { useI18n } from "~/i18n/react";
import { formatDateWithYear, formatMoney, formatTime, localDateOf } from "~/lib/format";
import { InfoHint, ReportSection } from "../reports/report-ui";

export type Heading = "h3" | "h4";
type BreakdownRow = { key: string; label: string; values: string[]; action?: ReactNode };
const PAGE_SIZE = 24;

export function SalesFamilies({
  rows,
  headingLevel,
}: {
  rows: SalesFamilyTotal[];
  headingLevel: Heading;
}) {
  const { locale, t } = useI18n();
  return (
    <ReportSection
      headingLevel={headingLevel}
      title={t("accounting.families.title")}
      headline={formatMoney(
        rows.reduce((sum, row) => sum + row.amountCents, 0),
        "EUR",
        locale,
      )}
      info={t("accounting.families.basis")}
      empty={rows.length === 0}
    >
      <FinancialBreakdown
        bare
        headingLevel={headingLevel}
        title={t("accounting.families.title")}
        basis=""
        empty={t("accounting.families.empty")}
        labelColumn={t("accounting.families.family")}
        columns={[t("accounting.families.amount"), t("accounting.tax")]}
        rows={rows.map((row) => ({
          key: row.family,
          label: t(`accounting.families.${row.family}`),
          values: [row.amountCents, row.taxCents].map((cents) => formatMoney(cents, "EUR", locale)),
        }))}
      />
    </ReportSection>
  );
}

export function PromotionCollections({
  rows,
  headingLevel,
}: {
  rows: PromotionCollection[];
  headingLevel: Heading;
}) {
  const { locale, t } = useI18n();
  return (
    <ReportSection
      headingLevel={headingLevel}
      title={t("accounting.promotions.title")}
      headline={formatMoney(
        rows.reduce((sum, row) => sum + row.netCents, 0),
        "EUR",
        locale,
      )}
      info={t("accounting.promotions.basis")}
      empty={rows.length === 0}
    >
      <FinancialBreakdown
        bare
        headingLevel={headingLevel}
        title={t("accounting.promotions.title")}
        basis=""
        empty={t("accounting.promotions.empty")}
        labelColumn={t("accounting.promotions.offer")}
        stackWhenNarrow
        columns={[t("accounting.collected"), t("accounting.refunded"), t("accounting.net")]}
        rows={rows.map((row) => ({
          key: JSON.stringify([row.name, row.code]),
          label: `${row.name} (${row.code})`,
          values: [row.collectedCents, row.refundedCents, row.netCents].map((cents) =>
            formatMoney(cents, "EUR", locale),
          ),
        }))}
      />
    </ReportSection>
  );
}

export function SalesItems({
  rows,
  headingLevel,
}: {
  rows: SettledSaleItem[];
  headingLevel: Heading;
}) {
  const { locale, t } = useI18n();
  const [requestedPage, setPage] = useState(0);
  const pageCount = Math.ceil(rows.length / PAGE_SIZE);
  const page = Math.max(0, Math.min(requestedPage, pageCount - 1));
  const number = new Intl.NumberFormat(locale);
  return (
    <ReportSection
      headingLevel={headingLevel}
      title={t("accounting.items.title")}
      info={t("accounting.items.basis")}
      empty={rows.length === 0}
    >
      <FinancialBreakdown
        bare
        headingLevel={headingLevel}
        title={t("accounting.items.title")}
        basis=""
        empty={t("accounting.families.empty")}
        labelColumn={t("accounting.items.item")}
        columns={[
          t("accounting.items.quantity"),
          t("accounting.families.amount"),
          t("accounting.tax"),
        ]}
        stackWhenNarrow
        rows={rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((row) => {
          const family = t(`accounting.families.${row.family}`);
          return {
            key: JSON.stringify([row.family, row.itemId, row.name]),
            label: row.name ? `${row.name} · ${family}` : family,
            values: [
              row.quantity === null ? "—" : number.format(row.quantity),
              formatMoney(row.amountCents, "EUR", locale),
              formatMoney(row.taxCents, "EUR", locale),
            ],
          };
        })}
      />
      <BreakdownPager
        page={page}
        pageCount={pageCount}
        setPage={setPage}
        previous={t("accounting.items.previous")}
        next={t("accounting.items.next")}
      />
    </ReportSection>
  );
}

export function ScheduledRevenue({
  forecast,
  headingLevel,
  timezone,
}: {
  forecast: RevenueForecast;
  headingLevel: Heading;
  timezone: string;
}) {
  const { locale, t } = useI18n();
  const [requestedPage, setPage] = useState(0);
  const pageCount = Math.ceil(forecast.rows.length / PAGE_SIZE);
  const page = Math.max(0, Math.min(requestedPage, pageCount - 1));
  const checkedAt = `${formatDateWithYear(localDateOf(forecast.asOf, timezone), locale)} · ${formatTime(forecast.asOf, timezone, locale)}`;
  return (
    <ReportSection
      headingLevel={headingLevel}
      title={t("accounting.forecast.title")}
      headline={forecast.totals
        .map(({ currency, amountCents }) => formatMoney(amountCents, currency, locale))
        .join(" · ")}
      info={`${t("accounting.forecast.basis")} ${t("accounting.forecast.checkedAt", { at: checkedAt })}`}
      empty={forecast.rows.length === 0}
    >
      <FinancialBreakdown
        bare
        headingLevel={headingLevel}
        title={t("accounting.forecast.title")}
        basis=""
        empty={t("accounting.forecast.empty")}
        labelColumn={t("accounting.forecast.date")}
        columns={[t("accounting.forecast.lines"), t("accounting.forecast.value")]}
        stackWhenNarrow
        summary={
          forecast.pendingPriceLines > 0 && (
            <p className="text-sm font-medium text-warning-fg">
              {t("accounting.forecast.pendingLines")}:{" "}
              {forecast.pendingPriceLines.toLocaleString(locale)}
            </p>
          )
        }
        rows={forecast.rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((row) => {
          const date = formatDateWithYear(row.date, locale);
          return {
            key: JSON.stringify([row.date, row.currency]),
            label: row.currency ? `${date} · ${row.currency}` : date,
            values: [
              row.appointmentLines.toLocaleString(locale),
              row.currency === null
                ? t("accounting.forecast.pending")
                : formatMoney(row.amountCents, row.currency, locale),
            ],
          };
        })}
      />
      <BreakdownPager
        page={page}
        pageCount={pageCount}
        setPage={setPage}
        previous={t("table.previous")}
        next={t("table.next")}
      />
    </ReportSection>
  );
}

export function BreakdownPager({
  page,
  pageCount,
  setPage,
  previous,
  next,
  disabled = false,
}: {
  page: number;
  pageCount: number;
  setPage: (page: number) => void;
  previous: string;
  next: string;
  disabled?: boolean;
}) {
  if (pageCount < 2) return null;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button
        type="button"
        variant="ghost"
        disabled={disabled || page === 0}
        onClick={() => setPage(page - 1)}
      >
        {previous}
      </Button>
      <span aria-live="polite" className="text-sm tabular-nums text-muted">
        {page + 1} / {pageCount}
      </span>
      <Button
        type="button"
        variant="ghost"
        disabled={disabled || page + 1 >= pageCount}
        onClick={() => setPage(page + 1)}
      >
        {next}
      </Button>
    </div>
  );
}

export function FinancialBreakdown({
  headingLevel: Heading,
  title,
  basis,
  empty,
  labelColumn,
  columns,
  rows,
  summary,
  actionColumn,
  stackWhenNarrow = false,
  bare = false,
}: {
  /** Inside a report card that already shows the name and the method: only the table. */
  bare?: boolean;
  headingLevel: Heading;
  title: string;
  basis: string;
  empty: string;
  labelColumn: string;
  columns: string[];
  rows: BreakdownRow[];
  summary?: ReactNode;
  actionColumn?: string;
  stackWhenNarrow?: boolean;
}) {
  const headingId = useId();
  const basisId = useId();
  return (
    <div className="@container min-w-0 space-y-2">
      {bare ? (
        // The card around it already has the heading; this only names the table.
        <span id={headingId} hidden>
          {title}
        </span>
      ) : (
        <Heading id={headingId} className="font-semibold">
          {title}
        </Heading>
      )}
      {/* The method stays available to screen readers; sighted users open it on request. */}
      <p id={basisId} hidden>
        {basis}
      </p>
      {basis && !bare && <InfoHint>{basis}</InfoHint>}
      {summary}
      {rows.length ? (
        <>
          <section
            aria-labelledby={headingId}
            // Keyboard users must be able to scroll the table.
            tabIndex={0}
            className={`max-h-96 overflow-auto rounded-xl border border-line bg-surface focus-visible:outline-2 focus-visible:outline-ring ${stackWhenNarrow ? "hidden @lg:block" : ""}`}
          >
            <table
              aria-labelledby={headingId}
              aria-describedby={basisId}
              className="w-full border-separate border-spacing-0 text-sm"
            >
              <thead className="sticky top-0 z-20 bg-surface text-muted">
                <tr>
                  <th
                    scope="col"
                    className="sticky start-0 bg-surface px-3 py-3 text-start font-medium"
                  >
                    {labelColumn}
                  </th>
                  {columns.map((label) => (
                    <th key={label} scope="col" className="px-3 py-3 text-end font-medium">
                      {label}
                    </th>
                  ))}
                  {actionColumn && (
                    <th scope="col" className="px-3 py-3 text-end font-medium">
                      {actionColumn}
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.key}>
                    <th
                      scope="row"
                      className="sticky start-0 z-10 max-w-48 border-t border-line bg-surface px-3 py-2.5 text-start font-medium [overflow-wrap:anywhere]"
                    >
                      {row.label}
                    </th>
                    {row.values.map((value, index) => (
                      <td
                        key={columns[index]}
                        className="whitespace-nowrap border-t border-line px-3 py-2.5 text-end tabular-nums"
                      >
                        {value}
                      </td>
                    ))}
                    {actionColumn && (
                      <td className="border-t border-line px-3 py-2 text-end">{row.action}</td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          {stackWhenNarrow && (
            <ul
              aria-labelledby={headingId}
              aria-describedby={basisId}
              className="divide-y divide-line rounded-xl border border-line bg-surface @lg:hidden"
            >
              {rows.map((row) => (
                <li key={row.key} className="space-y-2 p-3">
                  <p className="text-sm font-semibold [overflow-wrap:anywhere]">{row.label}</p>
                  <dl className="flex flex-wrap gap-x-4 gap-y-2">
                    {row.values.map((value, index) => (
                      <div key={columns[index]} className="space-y-0.5">
                        <dt className="text-xs text-muted">{columns[index]}</dt>
                        <dd className="text-sm tabular-nums">{value}</dd>
                      </div>
                    ))}
                  </dl>
                  {row.action}
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p className="text-sm text-muted">{empty}</p>
      )}
    </div>
  );
}
