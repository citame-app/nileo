/**
 * The business area's pages: reports (overview, team, commissions, profitability), marketing
 * (campaigns, reviews, portfolio) and inventory (products, stock movements).
 *
 * Other areas may push:
 * - `{ kind: "business.reports" }`: how the centre is doing (`view: "team"` for each professional).
 * - `{ kind: "business.commission", staffId, name }`: one professional's commissions and payouts.
 * - `{ kind: "business.inventory", lowStock: true }`: the products running low.
 * - `{ kind: "business.product", id }`: one product's stock, to adjust or receive it.
 * - `{ kind: "business.stockTakes" }`: the stock counts; `{ kind: "business.stockTake", id }` one.
 * - `{ kind: "business.finance", tab }`: tax by rate, tips, discounts and receivables.
 * - `{ kind: "business.atRisk" }`: clients overdue for their usual visit.
 */
import type { Component } from "nsh";
import { t } from "nsh/i18n";
import { permissions } from "../../data/workspace";
import type { Route } from "../../nav";
import { useNav } from "../../nav";
import { Card, Divider, Row, SectionTitle } from "../../ui/kit";
import { AtRisk } from "./AtRisk";
import { CampaignDetail, Campaigns } from "./Campaigns";
import { CommissionStatement, Commissions } from "./Commissions";
import { Finance, type FinanceTab } from "./Finance";
import { Inventory, Ledger, ProductDetail } from "./Inventory";
import { MessageUsage } from "./MessageUsage";
import { Portfolio } from "./Portfolio";
import { Profitability } from "./Profitability";
import { Reports } from "./Reports";
import { Reviews } from "./Reviews";
import { StockTakeDetail, StockTakes } from "./StockTakes";

export type BusinessRoute =
  | { kind: "business.reports"; view?: "overview" | "team" }
  | { kind: "business.commissions" }
  | { kind: "business.commission"; staffId: string; name: string }
  | { kind: "business.profitability" }
  | { kind: "business.finance"; tab?: FinanceTab }
  | { kind: "business.atRisk" }
  | { kind: "business.messageUsage" }
  | { kind: "business.reviews" }
  | { kind: "business.campaigns" }
  | { kind: "business.campaign"; id: string }
  | { kind: "business.portfolio" }
  | { kind: "business.inventory"; lowStock?: boolean }
  | { kind: "business.product"; id: string }
  | { kind: "business.ledger" }
  | { kind: "business.stockTakes" }
  | { kind: "business.stockTake"; id: string };

export function renderBusiness(route: Route): ReturnType<Component> | undefined {
  switch (route.kind) {
    case "business.reports":
      return <Reports view={route.view} />;
    case "business.commissions":
      return <Commissions />;
    case "business.commission":
      return <CommissionStatement staffId={route.staffId} name={route.name} />;
    case "business.profitability":
      return <Profitability />;
    case "business.finance":
      return <Finance tab={route.tab} />;
    case "business.atRisk":
      return <AtRisk />;
    case "business.messageUsage":
      return <MessageUsage />;
    case "business.reviews":
      return <Reviews />;
    case "business.campaigns":
      return <Campaigns />;
    case "business.campaign":
      return <CampaignDetail id={route.id} />;
    case "business.portfolio":
      return <Portfolio />;
    case "business.inventory":
      return <Inventory lowStock={route.lowStock} />;
    case "business.product":
      return <ProductDetail id={route.id} />;
    case "business.ledger":
      return <Ledger />;
    case "business.stockTakes":
      return <StockTakes />;
    case "business.stockTake":
      return <StockTakeDetail id={route.id} />;
    default:
      return undefined;
  }
}

/** This area's rows in "More" (a SectionTitle and a Card), or nothing without permission. */
export function BusinessSection() {
  const nav = useNav();
  const access = () => permissions();
  const reports = () => access()?.financialReports === true;
  const money = () => reports() && access()?.commerce === true;
  const marketing = () => access()?.editCatalog === true;
  const inventory = () => access()?.readInventory === true;
  return (
    <If when={reports() || marketing() || inventory()}>
      <SectionTitle>{t("business.section")}</SectionTitle>
      <Card>
        <If when={reports()}>
          <Row
            testID="open-reports"
            title={t("business.reports.title")}
            subtitle={t("business.reports.subtitle")}
            onPress={() => nav.push({ kind: "business.reports" })}
          />
          <Divider />
          <Row
            testID="open-finance"
            title={t("business.finance.title")}
            subtitle={t("business.finance.row")}
            onPress={() => nav.push({ kind: "business.finance" })}
          />
          <If when={access()?.clients}>
            <Divider />
            <Row
              testID="open-at-risk"
              title={t("business.atRisk.title")}
              onPress={() => nav.push({ kind: "business.atRisk" })}
            />
          </If>
        </If>
        <If when={money()}>
          <Divider />
          <Row
            testID="open-commissions-list"
            title={t("business.commissions.title")}
            onPress={() => nav.push({ kind: "business.commissions" })}
          />
          <Divider />
          <Row
            testID="open-profitability-page"
            title={t("business.profit.title")}
            onPress={() => nav.push({ kind: "business.profitability" })}
          />
        </If>
        <If when={marketing()}>
          <If when={reports()}>
            <Divider />
          </If>
          <Row
            testID="open-reviews"
            title={t("business.reviews.title")}
            onPress={() => nav.push({ kind: "business.reviews" })}
          />
          <Divider />
          <Row
            testID="open-campaigns"
            title={t("business.campaigns.title")}
            onPress={() => nav.push({ kind: "business.campaigns" })}
          />
          <Divider />
          <Row
            testID="open-portfolio"
            title={t("business.portfolio.title")}
            onPress={() => nav.push({ kind: "business.portfolio" })}
          />
          <Divider />
          <Row
            testID="open-message-usage"
            title={t("business.usage.title")}
            subtitle={t("business.usage.row")}
            onPress={() => nav.push({ kind: "business.messageUsage" })}
          />
        </If>
        <If when={inventory()}>
          <If when={reports() || marketing()}>
            <Divider />
          </If>
          <Row
            testID="open-inventory"
            title={t("business.inventory.title")}
            subtitle={t("business.inventory.subtitle")}
            onPress={() => nav.push({ kind: "business.inventory" })}
          />
          <Divider />
          <Row
            testID="open-stock-takes"
            title={t("business.stockTakes.title")}
            subtitle={t("business.stockTakes.subtitle")}
            onPress={() => nav.push({ kind: "business.stockTakes" })}
          />
        </If>
      </Card>
    </If>
  );
}
