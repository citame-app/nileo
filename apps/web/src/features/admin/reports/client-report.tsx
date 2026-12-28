import type { ReportClients } from "@sob/contracts";
import { useId } from "react";
import { Button } from "~/components/ui/button";
import { DownloadIcon, UsersIcon } from "~/components/ui/icons";
import { EmptyState } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { formatDateWithYear, formatMoney } from "~/lib/format";
import { csvCell } from "./logic";
import { InfoHint, RankList, ReportPanel, ReportSection } from "./report-ui";

export function clientReportCsv(report: ReportClients) {
  const rows = report.rows.map(({ date, newClients, returningClients }) =>
    [date, newClients, returningClients].join(","),
  );
  return ["date,new_clients,returning_clients", ...rows, ""].join("\r\n");
}

export function clientGroupReportCsv(groups: NonNullable<ReportClients["groups"]>) {
  const rows = groups.map(({ name, clients }) => [csvCell(name), clients].join(","));
  return ["group,clients", ...rows, ""].join("\r\n");
}

const frequencyBands = ["one", "two", "threeOrMore"] as const;
type Frequency = NonNullable<ReportClients["frequency"]>;

export function clientFrequencyReportCsv(frequency: Frequency) {
  const rows = frequencyBands.map((band) => [band, frequency[band]].join(","));
  return ["visit_frequency,clients", ...rows, ""].join("\r\n");
}

export function clientCollectionsReportCsv(
  collections: NonNullable<ReportClients["topCollections"]>,
) {
  const rows = collections.map(({ name, netCents }) => [csvCell(name), netCents, "EUR"].join(","));
  return ["client,net_cents,currency", ...rows, ""].join("\r\n");
}

export function ClientReportView({
  report,
  onExportGroups,
  onExportFrequency,
  onExportCollections,
}: {
  report: ReportClients;
  onExportGroups: () => void;
  onExportFrequency: () => void;
  onExportCollections: () => void;
}) {
  const { t, locale } = useI18n();
  const captionId = useId();
  const numbers = new Intl.NumberFormat(locale);
  const frequency = report.frequency;
  const csv = (label: string, onClick: () => void) => (
    <Button variant="ghost" onClick={onClick} aria-label={label}>
      <DownloadIcon />
      CSV
    </Button>
  );
  const tiles = [
    { label: t("reports.clients.new"), value: report.totals.newClients },
    { label: t("reports.clients.returning"), value: report.totals.returningClients },
    ...(frequency
      ? [{ label: t("reports.clients.repeat"), value: frequency.two + frequency.threeOrMore }]
      : []),
  ];

  return (
    <div className="space-y-4">
      <section aria-labelledby={captionId} className="space-y-2">
        <h2 id={captionId} className="sr-only">
          {t("reports.clients.title")}
        </h2>
        <dl className={`grid gap-3 ${tiles.length > 2 ? "grid-cols-3" : "grid-cols-2"}`}>
          {tiles.map((tile) => (
            <div
              key={tile.label}
              className="min-w-0 rounded-xl border border-line bg-surface p-3 sm:p-4"
            >
              <dt className="text-xs text-muted sm:text-sm">{tile.label}</dt>
              <dd className="mt-1 font-display text-2xl font-semibold tabular-nums sm:text-3xl">
                {numbers.format(tile.value)}
              </dd>
            </div>
          ))}
        </dl>
        <InfoHint>{t("reports.clients.basis")}</InfoHint>
      </section>
      {!report.rows.length && (
        <EmptyState
          icon={<UsersIcon width={24} height={24} />}
          title={t("reports.clients.empty")}
        />
      )}
      {(frequency || report.topCollections) && (
        <div className="grid gap-4 lg:grid-cols-2">
          {report.topCollections && (
            <ReportPanel
              title={t("reports.clients.collections")}
              info={t("reports.clients.collectionsBasis")}
              actions={
                report.topCollections.length > 0 &&
                csv(t("reports.clients.exportCollections"), onExportCollections)
              }
            >
              <RankList
                label={t("reports.clients.collections")}
                empty={t("reports.clients.collectionsEmpty")}
                rows={report.topCollections.map(({ clientId, name, netCents }) => ({
                  key: clientId,
                  name,
                  amount: netCents,
                  value: formatMoney(netCents, "EUR", locale),
                }))}
              />
            </ReportPanel>
          )}
          {frequency && (
            <ReportPanel
              title={t("reports.clients.frequency")}
              info={t("reports.clients.frequencyBasis")}
              actions={csv(t("reports.clients.exportFrequency"), onExportFrequency)}
            >
              <RankList
                label={t("reports.clients.frequency")}
                empty={t("reports.clients.empty")}
                rows={frequencyBands.map((band) => ({
                  key: band,
                  name: t(`reports.clients.frequency.${band}`),
                  amount: frequency[band],
                  value: numbers.format(frequency[band]),
                }))}
              />
            </ReportPanel>
          )}
        </div>
      )}
      <div className="space-y-3">
        {report.rows.length > 0 && (
          <ReportSection title={t("reports.clients.daily")}>
            <div
              // Keyboard users need to focus this scroll region.
              tabIndex={0}
              className="max-h-[28rem] overflow-auto rounded-lg border border-line focus-visible:outline-2 focus-visible:outline-ring"
            >
              <table className="w-full text-sm">
                <caption className="sr-only">{t("reports.clients.daily")}</caption>
                <thead className="sticky top-0 bg-surface text-muted">
                  <tr>
                    <th scope="col" className="px-3 py-3 text-start font-medium">
                      {t("reports.col.date")}
                    </th>
                    <th scope="col" className="px-3 py-3 text-end font-medium">
                      {t("reports.clients.new")}
                    </th>
                    <th scope="col" className="px-3 py-3 text-end font-medium">
                      {t("reports.clients.returning")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {report.rows.map((row) => (
                    <tr key={row.date} className="border-t border-line">
                      <th scope="row" className="px-3 py-2.5 text-start font-medium">
                        <time dateTime={row.date}>{formatDateWithYear(row.date, locale)}</time>
                      </th>
                      <td className="px-3 py-2.5 text-end tabular-nums">
                        {numbers.format(row.newClients)}
                      </td>
                      <td className="px-3 py-2.5 text-end tabular-nums">
                        {numbers.format(row.returningClients)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </ReportSection>
        )}
        {report.groups && (
          <ReportSection
            title={t("reports.clients.groups")}
            info={t("reports.clients.groupsBasis")}
            empty={report.groups.length === 0}
            actions={csv(t("reports.clients.exportGroups"), onExportGroups)}
          >
            <RankList
              label={t("reports.clients.groups")}
              empty={t("reports.clients.groupsEmpty")}
              rows={report.groups.map(({ name, clients }) => ({
                key: name,
                name,
                amount: clients,
                value: numbers.format(clients),
              }))}
            />
          </ReportSection>
        )}
      </div>
    </div>
  );
}
