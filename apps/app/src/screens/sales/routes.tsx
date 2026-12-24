/**
 * The sales area's pages: gift cards, passes and memberships (bonos) with their catalogue, and
 * rewards (points and stamp cards). Selling one creates a receipt still to be charged; charging it
 * (and redeeming a card, a pass or points as a tender) is the checkout's.
 *
 * Other areas may push:
 * - `{ kind: "sales.giftCard", id }`: one gift card.
 * - `{ kind: "sales.pass", id }`: one client's pass or membership.
 * - `{ kind: "sales.clientRewards", clientId, name? }`: a client's points and stamp cards.
 */
import type { Component } from "nsh";
import { t } from "nsh/i18n";
import { permissions } from "../../data/workspace";
import type { Route } from "../../nav";
import { useNav } from "../../nav";
import { Card, Divider, Row, SectionTitle } from "../../ui/kit";
import { ClientRewards } from "./ClientRewards";
import { GiftCardDetail } from "./GiftCardDetail";
import { GiftCards } from "./GiftCards";
import { PassDetail } from "./PassDetail";
import { Passes } from "./Passes";
import { PlanEditor } from "./PlanEditor";
import { Rewards } from "./Rewards";

export { ClientSalesSummary } from "./ClientSalesSummary";

export type SalesRoute =
  | { kind: "sales.giftCards" }
  | { kind: "sales.giftCard"; id: string }
  | { kind: "sales.passes" }
  | { kind: "sales.pass"; id: string }
  /** The catalogue's plan to edit, or a new one without `id`. */
  | { kind: "sales.plan"; id?: string }
  | { kind: "sales.rewards" }
  | { kind: "sales.clientRewards"; clientId: string; name?: string };

export function renderSales(route: Route): ReturnType<Component> | undefined {
  switch (route.kind) {
    case "sales.giftCards":
      return <GiftCards />;
    case "sales.giftCard":
      return <GiftCardDetail id={route.id} />;
    case "sales.passes":
      return <Passes />;
    case "sales.pass":
      return <PassDetail id={route.id} />;
    case "sales.plan":
      return <PlanEditor id={route.id} />;
    case "sales.rewards":
      return <Rewards />;
    case "sales.clientRewards":
      return <ClientRewards clientId={route.clientId} name={route.name} />;
    default:
      return undefined;
  }
}

/** This area's rows in "More" (a SectionTitle and a Card), or nothing without permission. */
export function SalesSection() {
  const nav = useNav();
  return (
    <If when={permissions()?.commerce}>
      <SectionTitle>{t("sales.section")}</SectionTitle>
      <Card>
        <Row
          testID="open-gift-cards"
          title={t("sales.gift.title")}
          onPress={() => nav.push({ kind: "sales.giftCards" })}
        />
        <Divider />
        <Row
          testID="open-passes"
          title={t("sales.passes.title")}
          onPress={() => nav.push({ kind: "sales.passes" })}
        />
        <Divider />
        <Row
          testID="open-rewards"
          title={t("sales.rewards.title")}
          onPress={() => nav.push({ kind: "sales.rewards" })}
        />
      </Card>
    </If>
  );
}
