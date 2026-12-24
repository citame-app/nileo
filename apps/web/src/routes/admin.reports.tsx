import { canViewBusinessOverview, permissionsFor } from "@sob/contracts";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { PageHeading } from "~/components/pages";
import { AccountingView, SalesReport } from "~/features/admin/commerce/accounting-view";
import { ReportCatalog } from "~/features/admin/reports/catalog";
import { ChainReport } from "~/features/admin/reports/chain-report";
import { ReportFilterBar } from "~/features/admin/reports/filter-bar";
import { FinancialReports } from "~/features/admin/reports/financial-reports";
import {
  type ReportSection,
  resolveRange,
  validateReportsSearch,
} from "~/features/admin/reports/range";
import { ReportsView } from "~/features/admin/reports/reports-view";
import { adminHead } from "~/features/admin/route-head";
import { useI18n } from "~/i18n/react";

export const Route = createFileRoute("/admin/reports")({
  validateSearch: validateReportsSearch,
  head: adminHead("reports.title"),
  component: ReportsPage,
});

function ReportsPage() {
  const { t, timeZone } = useI18n();
  const { session } = Route.useRouteContext();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const [visited, setVisited] = useState(() => new Set<ReportSection>());
  const permissions = permissionsFor(session?.user.role ?? "client", session?.accessPreset);
  if (!session) return null;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());
  const marginPaging = {
    page: search.marginPage ?? 1,
    setPage: (page: number) =>
      void navigate({
        search: (current) => ({ ...current, marginPage: page > 1 ? page : undefined }),
      }),
  };
  const applyFinancialFilters = ({
    from,
    to,
    staffId,
  }: {
    from: string;
    to: string;
    staffId?: string;
  }) =>
    void navigate({
      search: (current) => ({
        ...current,
        preset: "custom",
        from,
        to,
        staff: staffId,
        marginPage: undefined,
      }),
    });
  if (search.client) {
    const range = resolveRange(search, today);
    return (
      <div className="view-reports">
        <PageHeading title={t("accounting.clientSales")} />
        <Link
          to="/admin/reports"
          search={{ preset: "last30" }}
          className="inline-flex min-h-11 items-center text-sm font-medium text-accent-text hover:underline"
        >
          {t("accounting.allReports")}
        </Link>
        {permissions.financialReports && permissions.clients && permissions.commerce ? (
          <SalesReport
            key={JSON.stringify([search.client, range.from, range.to, search.staff])}
            clientId={search.client}
            filters={{ ...range, staffId: search.staff }}
            onApply={applyFinancialFilters}
            marginPaging={marginPaging}
          />
        ) : (
          <p role="status">{t("accounting.clientReportRestricted")}</p>
        )}
      </div>
    );
  }
  const all = permissions.allCalendars;
  const sections: ReportSection[] = ["overview"];
  if (permissions.financialReports) sections.push("clients", "financial");
  const owner = session.user.role === "owner";
  if (owner) sections.push("chain");
  const requestedSection = search.section ?? "overview";
  // Commissions are configured in Team → Commissions; old links land on a pointer there.
  const commissionsMoved = requestedSection === "commissions" && permissions.commerce;
  const section = sections.includes(requestedSection) ? requestedSection : "overview";
  // One period for every tab: the same filter bar drives overview, clients and financial.
  const financialRange = resolveRange(search, today);
  const setSearch = (next: typeof search) =>
    void navigate({
      search: (current) => ({ ...next, section: current.section, marginPage: undefined }),
      replace: true,
    });
  return (
    <div className="view-reports">
      <PageHeading title={t("reports.title")} lead={t(all ? "reports.lead" : "reports.leadOwn")} />
      <nav className="commerce-section-nav" aria-label={t("reports.title")}>
        {sections.map((value) => (
          <button
            type="button"
            key={value}
            aria-pressed={section === value}
            onClick={() => {
              setVisited((current) => new Set([...current, section]));
              void navigate({ search: (current) => ({ ...current, section: value }) });
            }}
          >
            {t(
              value === "overview"
                ? "pos.overview"
                : value === "clients"
                  ? "reports.clients"
                  : value === "financial"
                    ? "pos.financialReports"
                    : value === "chain"
                      ? "chain.tab"
                      : "accounting.commissions",
            )}
          </button>
        ))}
      </nav>
      <ReportCatalog
        sections={sections}
        onOpen={(target, anchor) => {
          setVisited((current) => new Set([...current, section]));
          void navigate({ search: (current) => ({ ...current, section: target }) }).then(() => {
            if (anchor) {
              window.setTimeout(
                () => document.getElementById(anchor)?.scrollIntoView({ block: "start" }),
                150,
              );
            }
          });
        }}
      />
      {permissions.commerce && (
        <p className="my-3 text-sm text-muted">
          {t("reportsUx.commissionsMoved")}{" "}
          <Link
            to="/admin/staff"
            search={{ section: "commissions", tab: "hours" }}
            className="font-medium text-accent-text underline underline-offset-4"
          >
            {t("reportsUx.commissionsLink")}
          </Link>
        </p>
      )}
      {commissionsMoved && (
        <p role="status" className="rounded-lg border border-line bg-sunken p-3 text-sm">
          {t("reportsUx.commissionsMovedNotice")}
        </p>
      )}
      <div
        hidden={section !== "overview" && !(section === "clients" && permissions.financialReports)}
      >
        <ReportsView
          search={all ? search : { ...search, staff: undefined }}
          onSearchChange={(next) =>
            void navigate({
              search: (current) => ({ ...next, section: current.section }),
              replace: true,
            })
          }
          role={all ? "owner" : session.user.role}
          showClients={section === "clients" && permissions.financialReports}
          visible={section === "overview" || section === "clients"}
          showBusinessOverview={canViewBusinessOverview(permissions)}
          viewerId={`${session.user.id}:${session.user.role}:${session.accessPreset ?? "default"}`}
        />
      </div>
      {(section === "financial" || visited.has("financial")) && permissions.financialReports && (
        <div hidden={section !== "financial"} className="space-y-6">
          <ReportFilterBar
            search={search}
            onSearchChange={setSearch}
            range={financialRange}
            showStaff
          />
          <div id="report-sales" />
          {/* Sibling keys must differ: a shared key left a stale copy on screen after a range change. */}
          <AccountingView
            key={JSON.stringify(["sales", financialRange.from, financialRange.to, search.staff])}
            role="owner"
            section="reports"
            sharedFilters
            salesFilters={{ ...financialRange, staffId: search.staff }}
            onApplySalesFilters={applyFinancialFilters}
            marginPaging={marginPaging}
          />
          <FinancialReports
            key={JSON.stringify(["fiscal", financialRange.from, financialRange.to, search.staff])}
            hideFilters
            initial={{ ...financialRange, staffId: search.staff }}
          />
        </div>
      )}
      {section === "chain" && owner && (
        <>
          <ReportFilterBar
            search={search}
            onSearchChange={setSearch}
            range={resolveRange(search, today)}
            showStaff={false}
          />
          <ChainReport
            hideRange
            range={resolveRange(search, today)}
            onRangeChange={({ from, to }) =>
              void navigate({
                search: (current) => ({ ...current, preset: "custom", from, to }),
                replace: true,
              })
            }
          />
        </>
      )}
    </div>
  );
}
