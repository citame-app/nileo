import type { TranslationKey } from "~/i18n";
import { useI18n } from "~/i18n/react";
import type { ReportSection } from "./range";

/** Every named report, where it lives and the anchor that scrolls to it. */
const CATALOG: { section: ReportSection; anchor: string; name: TranslationKey }[] = [
  { section: "overview", anchor: "report-kpis", name: "reportsUx.catalog.summary" },
  { section: "overview", anchor: "report-trend", name: "reportsUx.catalog.trend" },
  { section: "overview", anchor: "report-daily", name: "reportsUx.catalog.daily" },
  { section: "overview", anchor: "appointments-breakdown", name: "reportsUx.catalog.breakdown" },
  { section: "overview", anchor: "report-outcomes", name: "reportsUx.catalog.outcomes" },
  { section: "overview", anchor: "top-services", name: "reportsUx.catalog.services" },
  { section: "overview", anchor: "by-staff", name: "reportsUx.catalog.staff" },
  { section: "overview", anchor: "staff-occupancy", name: "reportsUx.catalog.occupancy" },
  { section: "clients", anchor: "", name: "reportsUx.catalog.clients" },
  { section: "clients", anchor: "report-ranking", name: "reportsUx.catalog.ranking" },
  { section: "clients", anchor: "report-at-risk", name: "reportsUx.catalog.atRisk" },
  { section: "financial", anchor: "report-sales", name: "reportsUx.catalog.sales" },
  { section: "financial", anchor: "report-fiscal", name: "reportsUx.catalog.fiscal" },
  { section: "financial", anchor: "report-tips", name: "reportsUx.catalog.tips" },
  { section: "financial", anchor: "report-discounts", name: "reportsUx.catalog.discounts" },
  { section: "financial", anchor: "report-receivables", name: "reportsUx.catalog.receivables" },
  { section: "chain", anchor: "chain-title", name: "reportsUx.catalog.chain" },
];

/**
 * "Informes": a collapsible index of the named reports, grouped by tab, so a report can be found
 * by its name instead of by scrolling long pages.
 */
export function ReportCatalog({
  sections,
  onOpen,
}: {
  sections: ReportSection[];
  onOpen: (section: ReportSection, anchor: string) => void;
}) {
  const { t } = useI18n();
  const groups = sections
    .map((section) => ({
      section,
      items: CATALOG.filter((item) => item.section === section),
    }))
    .filter((group) => group.items.length > 0);
  return (
    <details className="rounded-xl border border-line bg-surface p-4">
      <summary className="min-h-11 cursor-pointer content-center font-medium">
        {t("reportsUx.catalog.title")}
      </summary>
      <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {groups.map((group) => (
          <section key={group.section} aria-label={t(`reportsUx.tab.${group.section}`)}>
            <h3 className="mb-1 text-sm font-semibold text-muted">
              {t(`reportsUx.tab.${group.section}`)}
            </h3>
            <ul>
              {group.items.map((item) => (
                <li key={item.name}>
                  <button
                    type="button"
                    onClick={() => onOpen(item.section, item.anchor)}
                    className="inline-flex min-h-11 w-full items-center text-start text-sm text-accent-text hover:underline"
                  >
                    {t(item.name)}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </details>
  );
}
