import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useId } from "react";
import { Radio } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { useI18n } from "~/i18n/react";
import { adminStaffQuery } from "~/lib/admin-queries";
import { REPORT_PRESETS } from "./logic";
import type { ReportsSearch } from "./range";

/**
 * The one filter bar of every report tab: period (presets or custom dates) and professional,
 * applied as soon as they change and kept in the URL, so switching tabs keeps the same period.
 */
export function ReportFilterBar({
  search,
  onSearchChange,
  range,
  showStaff,
  children,
}: {
  search: ReportsSearch;
  onSearchChange: (search: ReportsSearch) => void;
  range: { from: string; to: string };
  showStaff: boolean;
  /** Tab-specific controls placed at the end (currency, export). */
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const staff = useQuery({ ...adminStaffQuery, enabled: showStaff });
  // Each tab keeps its own bar mounted: a shared radio name would make them one browser group,
  // so picking a period on one tab could be undone by the hidden bar of another.
  const group = useId();
  const setPreset = (preset: ReportsSearch["preset"]) => {
    const { from: _from, to: _to, marginPage: _page, ...rest } = search;
    onSearchChange(
      preset === "custom"
        ? { ...rest, preset, from: range.from, to: range.to }
        : { ...rest, preset },
    );
  };
  return (
    <div className="reports-toolbar flex flex-wrap items-end gap-3">
      <fieldset className="inline-flex flex-wrap rounded-md border border-line p-0.5">
        <legend className="sr-only">{t("reports.preset.label")}</legend>
        {[...REPORT_PRESETS, "custom" as const].map((preset) => (
          <span key={preset} className="relative">
            <Radio
              name={`report-preset-${group}`}
              aria-label={t(`reports.preset.${preset}`)}
              className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0"
              checked={search.preset === preset}
              onChange={() => setPreset(preset)}
            />
            <span className="flex min-h-11 items-center justify-center rounded px-3 text-sm font-medium text-muted peer-checked:bg-surface peer-checked:text-fg peer-checked:shadow-sm peer-focus-visible:outline-3 peer-focus-visible:outline-ring">
              {t(`reports.preset.${preset}`)}
            </span>
          </span>
        ))}
      </fieldset>
      {search.preset === "custom" && (
        <>
          <TextField
            label={t("reports.from")}
            type="date"
            value={search.from ?? range.from}
            onChange={(e) => onSearchChange({ ...search, from: e.target.value })}
          />
          <TextField
            label={t("reports.to")}
            type="date"
            value={search.to ?? range.to}
            onChange={(e) => onSearchChange({ ...search, to: e.target.value })}
          />
        </>
      )}
      {showStaff && (
        <SelectField
          className="w-52 max-w-full"
          label={t("reports.staff")}
          value={search.staff ?? ""}
          options={[
            { value: "", label: t("reports.staff.all") },
            ...(staff.data ?? []).map((m) => ({ value: m.id, label: m.displayName })),
          ]}
          onChange={(value) => {
            const { staff: _drop, ...rest } = search;
            onSearchChange(value ? { ...rest, staff: value } : rest);
          }}
        />
      )}
      {children}
    </div>
  );
}
