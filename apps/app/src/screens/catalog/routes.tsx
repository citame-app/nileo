/**
 * The catalog area ("Gestión del centro"): services and their variants and extras, fixed-price
 * combinations, resources, peak prices, and the team with its hours, time off, date shifts,
 * capacity and access.
 *
 * Other areas may push:
 * - `{ kind: "catalog.member", id }`: one team member's page.
 * - `{ kind: "catalog.hours", staffId }`, `{ kind: "catalog.timeOff", staffId }`: their weekly
 *   hours or their time off.
 * - `{ kind: "catalog.service", id }`: one service's editor.
 */
import type { Component } from "nsh";
import { t } from "nsh/i18n";
import { permissions } from "../../data/workspace";
import type { Route } from "../../nav";
import { useNav } from "../../nav";
import { Card, Divider, Row, SectionTitle } from "../../ui/kit";
import { CombinationEditor, Combinations } from "./Combinations";
import { DateShifts } from "./DateShifts";
import { Member } from "./Member";
import { PeakPrices } from "./PeakPrices";
import { Resources } from "./Resources";
import { ServiceEditor } from "./ServiceEditor";
import { Services } from "./Services";
import { Team } from "./Team";
import { TimeOffPage } from "./TimeOff";
import { WorkingHours } from "./WorkingHours";

export type CatalogRoute =
  | { kind: "catalog.services" }
  | { kind: "catalog.service"; id?: string; parentId?: string; option?: "variant" | "addon" }
  | { kind: "catalog.combinations" }
  | { kind: "catalog.combination"; id?: string }
  | { kind: "catalog.resources" }
  | { kind: "catalog.peakPrices" }
  | { kind: "catalog.team" }
  | { kind: "catalog.member"; id: string }
  | { kind: "catalog.hours"; staffId: string }
  | { kind: "catalog.timeOff"; staffId: string }
  | { kind: "catalog.dateShifts"; staffId: string };

export function renderCatalog(route: Route): ReturnType<Component> | undefined {
  switch (route.kind) {
    case "catalog.services":
      return <Services />;
    case "catalog.service":
      return <ServiceEditor id={route.id} parentId={route.parentId} option={route.option} />;
    case "catalog.combinations":
      return <Combinations />;
    case "catalog.combination":
      return <CombinationEditor id={route.id} />;
    case "catalog.resources":
      return <Resources />;
    case "catalog.peakPrices":
      return <PeakPrices />;
    case "catalog.team":
      return <Team />;
    case "catalog.member":
      return <Member id={route.id} />;
    case "catalog.hours":
      return <WorkingHours staffId={route.staffId} />;
    case "catalog.timeOff":
      return <TimeOffPage staffId={route.staffId} />;
    case "catalog.dateShifts":
      return <DateShifts staffId={route.staffId} />;
    default:
      return undefined;
  }
}

/** This area's rows in "More" (a SectionTitle and a Card), or nothing without permission. */
export function CatalogSection() {
  const nav = useNav();
  const catalog = () => permissions()?.editCatalog === true;
  const team = () => permissions()?.editSchedules === true;
  return (
    <If when={catalog() || team()}>
      <SectionTitle>{t("catalog.section")}</SectionTitle>
      <Card>
        <If when={catalog()}>
          <Row
            testID="open-catalog-services"
            title={t("catalog.services.title")}
            subtitle={t("catalog.services.subtitle")}
            onPress={() => nav.push({ kind: "catalog.services" })}
          />
          <Divider />
          <Row
            testID="open-catalog-combinations"
            title={t("catalog.combinations.title")}
            onPress={() => nav.push({ kind: "catalog.combinations" })}
          />
          <Divider />
          <Row
            testID="open-catalog-resources"
            title={t("catalog.resources.title")}
            onPress={() => nav.push({ kind: "catalog.resources" })}
          />
          <Divider />
          <Row
            testID="open-catalog-peak-prices"
            title={t("catalog.peak.title")}
            onPress={() => nav.push({ kind: "catalog.peakPrices" })}
          />
        </If>
        <If when={team()}>
          <If when={catalog()}>
            <Divider />
          </If>
          <Row
            testID="open-catalog-team"
            title={t("catalog.team.title")}
            subtitle={t("catalog.team.subtitle")}
            onPress={() => nav.push({ kind: "catalog.team" })}
          />
        </If>
      </Card>
    </If>
  );
}
