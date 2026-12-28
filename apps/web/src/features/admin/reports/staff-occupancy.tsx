import type { ReportSummary } from "@sob/contracts";
import { createColumnHelper, type SortingState } from "@tanstack/react-table";
import { useMemo, useState } from "react";
import { DataTable, type DataTableFeatures } from "~/components/ui/data-table";
import { useI18n } from "~/i18n/react";
import { formatRate, OCCUPANCY_MINUTES, sortBy } from "./logic";
import { ReportSection } from "./report-ui";

type StaffRow = ReportSummary["perStaff"][number];
const helper = createColumnHelper<DataTableFeatures, StaffRow>();
const sortGetters: Record<string, (row: StaffRow) => string | number> = {
  displayName: (row) => row.displayName.toLowerCase(),
  occupancyRate: (row) => row.occupancy?.occupancyRate ?? -1,
  ...Object.fromEntries(
    OCCUPANCY_MINUTES.map((key) => [key, (row: StaffRow) => row.occupancy?.[key] ?? -1]),
  ),
};

export function StaffOccupancy({ staff, rate }: { staff: StaffRow[]; rate?: string }) {
  const { t, locale } = useI18n();
  const [sorting, setSorting] = useState<SortingState>([{ id: "occupancyRate", desc: true }]);
  const rows = useMemo(() => sortBy(staff, sorting, sortGetters), [staff, sorting]);
  const columns = useMemo(() => {
    const value = new Intl.NumberFormat(locale);
    return helper.columns([
      helper.accessor("displayName", {
        header: t("reports.col.staff"),
        meta: { cardTitle: true },
      }),
      ...OCCUPANCY_MINUTES.map((key) =>
        helper.accessor((row) => row.occupancy?.[key], {
          id: key,
          header: t(`reports.occupancy.${key}`),
          meta: { numeric: true },
          cell: ({ getValue }) => {
            const count = getValue();
            return count === undefined ? "—" : value.format(count);
          },
        }),
      ),
      helper.accessor((row) => row.occupancy?.occupancyRate, {
        id: "occupancyRate",
        header: t("reports.occupancy.rate"),
        meta: { numeric: true },
        cell: ({ getValue }) => formatRate(getValue() ?? null, locale),
      }),
    ]);
  }, [t, locale]);

  const title = t("reports.occupancy.title");
  return (
    <ReportSection
      id="staff-occupancy"
      title={title}
      headline={rate}
      info={t("reports.occupancy.help")}
    >
      <DataTable
        label={title}
        columns={columns}
        data={rows}
        getRowId={(row) => row.staffId}
        total={staff.length}
        page={1}
        pageSize={staff.length}
        paginate={false}
        onPageChange={() => {}}
        sorting={sorting}
        onSortingChange={setSorting}
      />
    </ReportSection>
  );
}
