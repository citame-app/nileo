/**
 * Charging: an appointment's checkout and a walk-in sale without an appointment. `SaleDraft` holds
 * what will be charged until "Crear ticket"; the receipt page then charges it.
 *
 * An appointment has one receipt, so one that already has it opens it straight away. Until someone
 * starts to pay, the receipt page can still change what it charges.
 */
import type { CalendarAppointment } from "@sob/contracts";
import { resource, signal } from "nsh";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { timeZone } from "../../data/workspace";
import { dateIn, dayRange } from "../../format";
import { EmptyState, ErrorState, Loading, Screen } from "../../ui/kit";
import { newKey } from "./money";
import { MoneyPage } from "./parts";
import { ReceiptBody } from "./Receipt";
import { SaleDraft } from "./SaleDraft";

type Resolution =
  | { kind: "receipt"; id: string }
  | { kind: "draft"; appointment: CalendarAppointment }
  | { kind: "blocked"; message: string };

/** The checkout of an appointment: its receipt when it has one, else the draft to make it. */
export function AppointmentCheckout(props: { appointmentId: string }) {
  const created = signal<string | null>(null);
  const resolution = resource(
    () => props.appointmentId,
    async (id, { signal: abort }): Promise<Resolution> => {
      const api = requireApi();
      const appointment = await api.appointments.calendarEntry(id, abort);
      if (appointment.status === "cancelled")
        return { kind: "blocked", message: t("money.checkout.cancelled") };
      if (appointment.externallySettled)
        return { kind: "blocked", message: t("money.checkout.settledElsewhere") };
      if (appointment.billingReviewReasons)
        return { kind: "blocked", message: t("money.checkout.needsReview") };
      if (appointment.services.some((s) => s.currency !== "EUR" || s.sourceUnpriced))
        return { kind: "blocked", message: t("money.checkout.needsReview") };
      const zone = timeZone();
      const day = dateIn(new Date(appointment.startsAt), zone);
      const unpaid = await api.commerce.unpaid(dayRange(day, zone), abort);
      const row = unpaid.appointments.find((item) => item.id === id);
      if (row?.receiptRestricted)
        return { kind: "blocked", message: t("money.checkout.restricted") };
      if (row?.receiptBalance) return { kind: "receipt", id: row.receiptBalance.id };
      if (row) return { kind: "draft", appointment };
      if (unpaid.billingReview?.some((item) => item.id === id))
        return { kind: "blocked", message: t("money.checkout.needsReview") };
      // Collected already: asking for its receipt without changes returns the one it has.
      const receipt = await api.commerce.create({
        appointmentId: id,
        currency: "EUR",
        lines: [],
        discountCents: 0,
        tipCents: 0,
        idempotencyKey: newKey(),
      });
      return { kind: "receipt", id: receipt.id };
    },
  );

  return (
    <MoneyPage testID="money-checkout" title={t("money.checkout.title")}>
      <Screen>
        <If
          when={created()}
          else={
            <If
              when={resolution()}
              else={
                <If when={resolution.error()} else={<Loading />}>
                  <ErrorState error={resolution.error()} onRetry={resolution.refetch} />
                </If>
              }
            >
              {(current) => {
                const value = current();
                switch (value.kind) {
                  case "receipt":
                    return <ReceiptBody id={value.id} />;
                  case "draft":
                    return (
                      <SaleDraft
                        appointment={value.appointment}
                        onCreated={(id) => created.set(id)}
                      />
                    );
                  case "blocked":
                    return (
                      <EmptyState
                        title={t("money.checkout.blockedTitle")}
                        message={value.message}
                      />
                    );
                }
              }}
            </If>
          }
        >
          {(id) => <ReceiptBody id={id()} />}
        </If>
      </Screen>
    </MoneyPage>
  );
}

/** A sale at the counter: products, services or a free amount, with or without a client. */
export function NewSale() {
  const created = signal<string | null>(null);
  return (
    <MoneyPage testID="money-sale" title={t("money.sale.title")}>
      <Screen>
        <If when={created()} else={<SaleDraft onCreated={(id) => created.set(id)} />}>
          {(id) => <ReceiptBody id={id()} />}
        </If>
      </Screen>
    </MoneyPage>
  );
}
