import type { ReportClientRankingRow, ReportQuery } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { createColumnHelper } from "@tanstack/react-table";
import { useMemo, useState } from "react";
import { buttonClasses } from "~/components/ui/button";
import { DataTable, type DataTableFeatures } from "~/components/ui/data-table";
import { DownloadIcon } from "~/components/ui/icons";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateWithYear, formatMoney } from "~/lib/format";

const columns = createColumnHelper<DataTableFeatures, ReportClientRankingRow>();
type Sort = "spend" | "visits";

/** Every client of the period ranked by net collections or completed visits. */
export function ClientRanking({
  filters,
}: {
  filters: Pick<ReportQuery, "from" | "to" | "staffId">;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-xl border border-line bg-surface p-4"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-heading">{t("reports.ranking.title")}</summary>
      {open && (
        <RankingTable
          key={JSON.stringify([filters.from, filters.to, filters.staffId])}
          filters={filters}
        />
      )}
    </details>
  );
}

function RankingTable({ filters }: { filters: Pick<ReportQuery, "from" | "to" | "staffId"> }) {
  const { t, locale } = useI18n();
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<Sort>("spend");
  const params = { ...filters, sort, page };
  const query = useQuery({
    queryKey: ["admin", "report", "client-ranking", params],
    queryFn: () => api().admin.clientRanking(params),
  });
  const numbers = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const fields = useMemo(
    () =>
      columns.columns([
        columns.accessor("rank", {
          header: t("reports.ranking.rank"),
          enableSorting: false,
          cell: ({ getValue }) => numbers.format(getValue()),
        }),
        columns.accessor("name", {
          header: t("reports.clients.customer"),
          enableSorting: false,
          meta: { cardTitle: true },
        }),
        columns.accessor("visits", {
          header: t("reports.ranking.visits"),
          enableSorting: false,
          cell: ({ getValue }) => numbers.format(getValue()),
        }),
        columns.accessor("netCents", {
          header: t("reports.clients.netCollections"),
          enableSorting: false,
          cell: ({ getValue }) => formatMoney(getValue(), "EUR", locale),
        }),
        columns.accessor("averageCents", {
          header: t("reports.ranking.average"),
          enableSorting: false,
          cell: ({ getValue }) => {
            const value = getValue();
            return value === null ? "—" : formatMoney(value, "EUR", locale);
          },
        }),
        columns.accessor("lastVisit", {
          header: t("reports.ranking.lastVisit"),
          enableSorting: false,
          cell: ({ getValue }) => {
            const value = getValue();
            return value ? formatDateWithYear(value, locale) : "—";
          },
        }),
      ]),
    // money only depends on locale.
    [locale, numbers, t],
  );
  const exportParams = new URLSearchParams({ from: filters.from, to: filters.to, sort });
  if (filters.staffId) exportParams.set("staffId", filters.staffId);
  return (
    <div className="mt-4 space-y-3">
      <p className="text-sm text-muted">{t("reports.ranking.basis")}</p>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <SelectField
          label={t("reports.ranking.sort")}
          value={sort}
          options={(["spend", "visits"] as const).map((value) => ({
            value,
            label: t(`reports.ranking.sort.${value}`),
          }))}
          onChange={(value) => {
            if (value !== "spend" && value !== "visits") return;
            setSort(value);
            setPage(1);
          }}
        />
        {!!query.data?.total && (
          <a
            className={buttonClasses({ variant: "secondary" })}
            href={`/api/admin/reports/client-ranking/export?${exportParams}`}
            download
          >
            <DownloadIcon />
            {t("reports.ranking.export")}
          </a>
        )}
      </div>
      {query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <DataTable
          label={t("reports.ranking.title")}
          columns={fields}
          data={query.data?.rows ?? []}
          getRowId={(row) => row.clientId}
          total={query.data?.total ?? 0}
          page={query.data?.page ?? 1}
          pageSize={query.data?.pageSize ?? 25}
          sorting={[]}
          onSortingChange={() => {}}
          onPageChange={setPage}
          loading={query.isPending}
          empty={<p className="text-muted">{t("reports.ranking.empty")}</p>}
        />
      )}
    </div>
  );
}
