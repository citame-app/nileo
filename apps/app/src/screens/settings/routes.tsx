/**
 * The settings area's pages: the salon's profile, how clients book, what they are told and how
 * (email, WhatsApp), invoicing, home visits, imported calendars, the chain of centres and API
 * keys. Most are the owner's (`manageSettings`); managers see invoicing and home visits read
 * only and manage the team's imported calendars.
 *
 * Other areas may push:
 * - `{ kind: "settings.booking" }`: online booking limits and the deposit policy.
 * - `{ kind: "settings.staffCalendars", staffId, name }`: one professional's imported calendars.
 * - `{ kind: "settings.whatsapp" }`: the WhatsApp Business connection.
 */
import type { Component } from "nsh";
import { t } from "nsh/i18n";
import { permissions } from "../../data/workspace";
import type { Route } from "../../nav";
import { useNav } from "../../nav";
import { Card, Divider, Row, SectionTitle } from "../../ui/kit";
import { ApiKeys } from "./ApiKeys";
import { Booking } from "./Booking";
import { Calendars, StaffCalendars } from "./Calendars";
import { Chain } from "./Chain";
import { Counter } from "./Counter";
import { EmailDelivery } from "./EmailDelivery";
import { Fiscal } from "./Fiscal";
import { HomeVisits, HomeVisitZone } from "./HomeVisits";
import { Notifications } from "./Notifications";
import { Profile } from "./Profile";
import { Tax } from "./Tax";
import { WhatsApp } from "./WhatsApp";

export type SettingsRoute =
  | { kind: "settings.profile" }
  | { kind: "settings.booking" }
  | { kind: "settings.counter" }
  | { kind: "settings.tax" }
  | { kind: "settings.notifications" }
  | { kind: "settings.email" }
  | { kind: "settings.whatsapp" }
  | { kind: "settings.fiscal" }
  | { kind: "settings.homeVisits" }
  /** A zone's editor; without `id`, a new zone. */
  | { kind: "settings.homeVisitZone"; id?: string }
  | { kind: "settings.calendars" }
  | { kind: "settings.staffCalendars"; staffId: string; name: string }
  | { kind: "settings.chain" }
  | { kind: "settings.apiKeys" };

export function renderSettings(route: Route): ReturnType<Component> | undefined {
  switch (route.kind) {
    case "settings.profile":
      return <Profile />;
    case "settings.booking":
      return <Booking />;
    case "settings.counter":
      return <Counter />;
    case "settings.tax":
      return <Tax />;
    case "settings.notifications":
      return <Notifications />;
    case "settings.email":
      return <EmailDelivery />;
    case "settings.whatsapp":
      return <WhatsApp />;
    case "settings.fiscal":
      return <Fiscal />;
    case "settings.homeVisits":
      return <HomeVisits />;
    case "settings.homeVisitZone":
      return <HomeVisitZone id={route.id} />;
    case "settings.calendars":
      return <Calendars />;
    case "settings.staffCalendars":
      return <StaffCalendars staffId={route.staffId} name={route.name} />;
    case "settings.chain":
      return <Chain />;
    case "settings.apiKeys":
      return <ApiKeys />;
    default:
      return undefined;
  }
}

/** This area's rows in "More" (a SectionTitle and a Card), or nothing without permission. */
export function SettingsSection() {
  const nav = useNav();
  const owner = () => permissions()?.manageSettings === true;
  /** Invoicing is read by whoever sells; home visits by every member of staff. */
  const fiscal = () => owner() || permissions()?.commerce === true;
  const team = () => permissions()?.editSchedules === true;
  const shown = () => owner() || team();
  return (
    <If when={shown()}>
      <SectionTitle>{t("settings.section")}</SectionTitle>
      <Card>
        <If when={owner()}>
          <Row
            testID="open-settings-profile"
            title={t("settings.profile.title")}
            subtitle={t("settings.profile.row")}
            onPress={() => nav.push({ kind: "settings.profile" })}
          />
          <Divider />
          <Row
            testID="open-settings-booking"
            title={t("settings.booking.title")}
            subtitle={t("settings.booking.row")}
            onPress={() => nav.push({ kind: "settings.booking" })}
          />
          <Divider />
          <Row
            testID="open-settings-counter"
            title={t("settings.counter.title")}
            subtitle={t("settings.counter.row")}
            onPress={() => nav.push({ kind: "settings.counter" })}
          />
          <Divider />
          <Row
            testID="open-settings-tax"
            title={t("settings.tax.title")}
            subtitle={t("settings.tax.row")}
            onPress={() => nav.push({ kind: "settings.tax" })}
          />
          <Divider />
          <Row
            testID="open-settings-notifications"
            title={t("settings.notifications.title")}
            subtitle={t("settings.notifications.row")}
            onPress={() => nav.push({ kind: "settings.notifications" })}
          />
          <Divider />
        </If>
        <If when={fiscal()}>
          <Row
            testID="open-settings-fiscal"
            title={t("settings.fiscal.title")}
            subtitle={t("settings.fiscal.row")}
            onPress={() => nav.push({ kind: "settings.fiscal" })}
          />
          <Divider />
        </If>
        <Row
          testID="open-settings-home-visits"
          title={t("settings.homeVisits.title")}
          subtitle={t("settings.homeVisits.row")}
          onPress={() => nav.push({ kind: "settings.homeVisits" })}
        />
        <If when={team()}>
          <Divider />
          <Row
            testID="open-settings-calendars"
            title={t("settings.calendars.title")}
            subtitle={t("settings.calendars.row")}
            onPress={() => nav.push({ kind: "settings.calendars" })}
          />
        </If>
        <If when={owner()}>
          <Divider />
          <Row
            testID="open-settings-chain"
            title={t("settings.chain.title")}
            subtitle={t("settings.chain.row")}
            onPress={() => nav.push({ kind: "settings.chain" })}
          />
          <Divider />
          <Row
            testID="open-settings-api-keys"
            title={t("settings.apiKeys.title")}
            subtitle={t("settings.apiKeys.row")}
            onPress={() => nav.push({ kind: "settings.apiKeys" })}
          />
        </If>
      </Card>
    </If>
  );
}
