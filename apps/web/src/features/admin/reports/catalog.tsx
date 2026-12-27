import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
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
  {
    section: "financial",
    anchor: "report-staff-methods",
    name: "reportsUx.catalog.staffMethods",
  },
  { section: "financial", anchor: "report-tips", name: "reportsUx.catalog.tips" },
  { section: "financial", anchor: "report-discounts", name: "reportsUx.catalog.discounts" },
  { section: "financial", anchor: "report-receivables", name: "reportsUx.catalog.receivables" },
  { section: "chain", anchor: "chain-title", name: "reportsUx.catalog.chain" },
];

/** Which reports kept on other pages the viewer may open. */
export interface CatalogAccess {
  commerce: boolean;
  manageCash: boolean;
  readInventory: boolean;
}

const CLOSED_KEY = "nileo:report-index-closed";
const itemClass =
  "inline-flex min-h-11 w-full items-center text-start text-sm text-accent-text hover:underline pointer-fine:min-h-7";

/**
 * "Informes": the index of every named report, grouped by tab, so a report can be found by its name
 * instead of by scrolling long pages. Reports that live next to the work they describe
 * (commissions, cash, stock) are listed too. Starts open except on phones, where it would push the
 * figures off the screen; closing it is remembered on the device.
 */
export function ReportCatalog({
  sections,
  access,
  onOpen,
}: {
  sections: ReportSection[];
  access: CatalogAccess;
  onOpen: (section: ReportSection, anchor: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(true);
  useEffect(() => {
    if (
      localStorage.getItem(CLOSED_KEY) !== null ||
      window.matchMedia?.("(max-width: 639px)").matches
    )
      setOpen(false);
  }, []);
  const groups = sections
    .map((section) => ({
      section,
      items: CATALOG.filter((item) => item.section === section),
    }))
    .filter((group) => group.items.length > 0);
  const elsewhere = access.commerce || access.manageCash || access.readInventory;
  return (
    <details
      className="mb-4 rounded-xl border border-line bg-surface px-4 py-2"
      // An unnamed group in the accessibility tree would not say what opens.
      aria-label={t("reportsUx.catalog.title")}
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (next === open) return;
        setOpen(next);
        if (next) localStorage.removeItem(CLOSED_KEY);
        else localStorage.setItem(CLOSED_KEY, "1");
      }}
    >
      <summary className="min-h-11 cursor-pointer content-center font-medium">
        {t("reportsUx.catalog.title")}
      </summary>
      <div className="grid gap-4 pb-2 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-6">
        {groups.map((group) => (
          <section
            key={group.section}
            aria-label={t(`reportsUx.tab.${group.section}`)}
            // The longest list takes two columns so the figures below stay on screen.
            className={group.items.length > 6 ? "sm:col-span-2" : undefined}
          >
            <h3 className="mb-1 text-sm font-semibold text-muted">
              {t(`reportsUx.tab.${group.section}`)}
            </h3>
            <ul className={group.items.length > 6 ? "sm:columns-2 sm:gap-4" : undefined}>
              {group.items.map((item) => (
                <li key={item.name}>
                  <button
                    type="button"
                    onClick={() => onOpen(item.section, item.anchor)}
                    className={itemClass}
                  >
                    {t(item.name)}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {elsewhere && (
          <section aria-label={t("reportsUx.catalog.elsewhere")}>
            <h3 className="mb-1 text-sm font-semibold text-muted">
              {t("reportsUx.catalog.elsewhere")}
            </h3>
            <ul>
              {access.commerce && (
                <li>
                  <Link
                    to="/admin/staff"
                    search={{ section: "commissions", tab: "hours" }}
                    className={itemClass}
                  >
                    {t("reportsUx.catalog.commissions")}
                  </Link>
                </li>
              )}
              {access.manageCash && (
                <li>
                  <Link to="/admin/commerce" search={{ view: "cash" }} className={itemClass}>
                    {t("reportsUx.catalog.cash")}
                  </Link>
                </li>
              )}
              {access.readInventory && (
                <li>
                  <Link to="/admin/commerce" search={{ view: "inventory" }} className={itemClass}>
                    {t("reportsUx.catalog.stock")}
                  </Link>
                </li>
              )}
            </ul>
          </section>
        )}
      </div>
    </details>
  );
}
