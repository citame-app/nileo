/**
 * The money area's pages: charging an appointment or a counter sale, receipts (tickets) with
 * their refunds, what is still to be collected, and the cash register.
 *
 * Other areas may push:
 * - `{ kind: "money.checkout", appointmentId }`: charge an appointment (or show its receipt).
 * - `{ kind: "money.visit", appointmentId }`: every appointment of its visit, collected together.
 * - `{ kind: "money.sale" }`: a counter sale without an appointment.
 * - `{ kind: "money.receipt", id }`: one receipt, e.g. after another area created it (a gift
 *   card or pass sold), to charge it.
 */
import type { Component } from "nsh";
import { t } from "nsh/i18n";
import { permissions } from "../../data/workspace";
import type { Route } from "../../nav";
import { useNav } from "../../nav";
import { Card, Divider, Row, SectionTitle } from "../../ui/kit";
import { AppointmentCheckout, NewSale } from "./Checkout";
import { Payouts } from "./Payouts";
import { ReceiptPage } from "./Receipt";
import { Receipts, Unpaid } from "./Receipts";
import { DrawerPage, Register } from "./Register";
import { VisitPage } from "./Visit";

export type MoneyRoute =
  | { kind: "money.checkout"; appointmentId: string }
  | { kind: "money.visit"; appointmentId: string }
  | { kind: "money.sale" }
  | { kind: "money.receipt"; id: string }
  | { kind: "money.receipts" }
  | { kind: "money.unpaid" }
  | { kind: "money.register" }
  /** One open cash drawer when the salon has several. */
  | { kind: "money.drawer"; id: string }
  /** What the online payment provider pays out to the bank. */
  | { kind: "money.payouts" };

export function renderMoney(route: Route): ReturnType<Component> | undefined {
  switch (route.kind) {
    case "money.checkout":
      return <AppointmentCheckout appointmentId={route.appointmentId} />;
    case "money.visit":
      return <VisitPage appointmentId={route.appointmentId} />;
    case "money.sale":
      return <NewSale />;
    case "money.receipt":
      return <ReceiptPage id={route.id} />;
    case "money.receipts":
      return <Receipts />;
    case "money.unpaid":
      return <Unpaid />;
    case "money.register":
      return <Register />;
    case "money.drawer":
      return <DrawerPage id={route.id} />;
    case "money.payouts":
      return <Payouts />;
    default:
      return undefined;
  }
}

/** This area's rows in "More" (a SectionTitle and a Card), or nothing without permission. */
export function MoneySection() {
  const nav = useNav();
  return (
    <If when={permissions()?.commerce}>
      <SectionTitle>{t("money.section")}</SectionTitle>
      <Card>
        <Row
          testID="open-new-sale"
          title={t("money.sale.title")}
          subtitle={t("money.sale.subtitle")}
          onPress={() => nav.push({ kind: "money.sale" })}
        />
        <Divider />
        <Row
          testID="open-unpaid"
          title={t("money.unpaid.title")}
          onPress={() => nav.push({ kind: "money.unpaid" })}
        />
        <Divider />
        <Row
          testID="open-receipts"
          title={t("money.receipts.title")}
          onPress={() => nav.push({ kind: "money.receipts" })}
        />
        <If when={permissions()?.manageCash}>
          <Divider />
          <Row
            testID="open-register"
            title={t("money.register.title")}
            onPress={() => nav.push({ kind: "money.register" })}
          />
        </If>
        <If when={permissions()?.financialReports}>
          <Divider />
          <Row
            testID="open-payouts"
            title={t("money.payouts.title")}
            subtitle={t("money.payouts.row")}
            onPress={() => nav.push({ kind: "money.payouts" })}
          />
        </If>
      </Card>
    </If>
  );
}
