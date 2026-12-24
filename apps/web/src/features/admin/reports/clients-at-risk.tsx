import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { DownloadIcon } from "~/components/ui/icons";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateWithYear } from "~/lib/format";
import { downloadCsv } from "../commerce/csv";
import { FinancialBreakdown } from "../commerce/financial-breakdowns";
import { atRiskCsv } from "./finance-logic";

const linkClass =
  "inline-flex min-h-11 items-center px-1 text-sm font-medium text-accent-text hover:underline";

/** Clients overdue for their usual visit, and waitlist entries that never turned into a booking. */
export function ClientsAtRisk() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-xl border border-line bg-surface p-4"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-heading">{t("reports.atRisk.title")}</summary>
      {open && <AtRiskBody />}
    </details>
  );
}

function AtRiskBody() {
  const { t, locale } = useI18n();
  const query = useQuery({
    queryKey: ["admin", "report", "clients-at-risk"],
    queryFn: () => api().admin.clientsAtRisk(),
  });
  if (query.isPending) return <Skeleton className="mt-3 h-32" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const report = query.data;
  const day = (date: string) => formatDateWithYear(date, locale);
  const days = (count: number) => t("reports.atRisk.days", { count });
  const actions = (clientId: string) => (
    <span className="inline-flex flex-wrap justify-end gap-x-2">
      <Link to="/admin/clients/$id" params={{ id: clientId }} className={linkClass}>
        {t("reports.atRisk.profile")}
      </Link>
      <Link to="/admin/messages" search={{ client: clientId }} className={linkClass}>
        {t("reports.atRisk.message")}
      </Link>
    </span>
  );
  return (
    <div className="mt-3 space-y-4">
      <FinancialBreakdown
        headingLevel="h3"
        title={t("reports.atRisk.title")}
        basis={t("reports.atRisk.help", {
          visits: report.minVisits,
          factor: new Intl.NumberFormat(locale).format(report.factor),
        })}
        empty={t("reports.atRisk.empty")}
        labelColumn={t("reports.atRisk.client")}
        columns={[
          t("reports.atRisk.visits"),
          t("reports.atRisk.lastVisit"),
          t("reports.atRisk.interval"),
          t("reports.atRisk.since"),
          t("reports.atRisk.overdue"),
        ]}
        actionColumn={t("reports.atRisk.actions")}
        summary={
          report.clientsTotal > report.clients.length && (
            <p className="text-sm text-muted">
              {t("reports.atRisk.more", {
                shown: report.clients.length,
                total: report.clientsTotal,
              })}
            </p>
          )
        }
        rows={report.clients.map((row) => ({
          key: row.clientId,
          label: row.name,
          values: [
            String(row.visits),
            day(row.lastVisit),
            days(Math.round(row.averageIntervalDays)),
            String(row.daysSinceLastVisit),
            String(row.overdueDays),
          ],
          action: actions(row.clientId),
        }))}
      />
      <FinancialBreakdown
        headingLevel="h3"
        title={t("reports.atRisk.waitlist")}
        basis={t("reports.atRisk.waitlistHelp")}
        empty={t("reports.atRisk.waitlistEmpty")}
        labelColumn={t("reports.atRisk.client")}
        columns={[
          t("reports.atRisk.services"),
          t("reports.atRisk.dates"),
          t("reports.atRisk.joined"),
          t("reports.atRisk.state"),
        ]}
        actionColumn={t("reports.atRisk.actions")}
        rows={report.waitlist.map((row) => ({
          key: row.entryId,
          label: row.name,
          values: [
            row.serviceNames.join(", "),
            `${day(row.fromDate)} – ${day(row.toDate)}`,
            day(row.createdAt.slice(0, 10)),
            t(`reports.atRisk.state.${row.state}`),
          ],
          action: actions(row.clientId),
        }))}
      />
      {(report.clients.length > 0 || report.waitlist.length > 0) && (
        <Button
          variant="secondary"
          onClick={() => downloadCsv(atRiskCsv(report), `clients-at-risk-${report.asOf}.csv`)}
        >
          <DownloadIcon />
          {t("reports.atRisk.export")}
        </Button>
      )}
    </div>
  );
}
