/**
 * Every appointment of one visit collected together: what each one owes, one payment method for
 * all, or one charge on the terminal. The API splits the amount between the receipts; the page
 * confirms the reviewed total, so a change made elsewhere is refused instead of charged.
 */
import { ApiError } from "@sob/api-client";
import type { TerminalCharge, VisitCheckout, VisitPaymentInput } from "@sob/contracts";
import { cleanup, effect, resource, Scroll, signal, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { appointmentsChanged } from "../../data/changes";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatTime } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  Divider,
  ErrorState,
  Loading,
  Row,
  Screen,
  SectionTitle,
} from "../../ui/kit";
import { isAmbiguous, moneyFailure } from "./errors";
import { counterOptions, MethodChoice } from "./MethodChoice";
import { euros, moneyChanged, newKey, onMoneyChanged, unresolvedAttempts } from "./money";
import { Banner, MoneyPage, TotalRow } from "./parts";
import { receiptStatusLabel } from "./Receipt";
import { TerminalStatus } from "./Terminal";

type Part = VisitCheckout["appointments"][number];
/** A visit payment in doubt: what was sent, to send exactly that again. */
type VisitDraft = { input: VisitPaymentInput; totalCents: number; label: string };

/** What a visit's appointment owes now, or why it is not part of this payment. */
export function partState(visit: VisitCheckout, part: Part): string {
  if (part.status === "cancelled") return t("status.cancelled");
  if (part.settledExternally) return t("money.visit.settledElsewhere");
  const receipt = part.receipt;
  if (!receipt) return "—";
  if (receipt.payments.some((p) => p.status === "pending" || p.status === "reconciliation"))
    return t("money.visit.bankPending");
  if (receipt.protection?.state !== "pending" && receipt.lines.some((line) => line.pricePending))
    return t("money.receipt.pricePending");
  const due = visit.paymentReview?.allocations.find((row) => row.receiptId === receipt.id);
  return due ? euros(due.amountCents) : receiptStatusLabel(receipt.status);
}

export function VisitPage(props: { appointmentId: string }) {
  return (
    <MoneyPage testID="money-visit" title={t("money.visit.title")}>
      <Screen>
        <VisitBody appointmentId={props.appointmentId} />
      </Screen>
    </MoneyPage>
  );
}

function VisitBody(props: { appointmentId: string }) {
  const nav = useNav();
  const visit = resource(
    () => props.appointmentId,
    (id) => requireApi().commerce.prepareVisit(id),
  );
  onMoneyChanged(() => visit.refetch());
  const capabilities = resource(() => requireApi().commerce.capabilities("admin"));
  const options = () => counterOptions(capabilities()?.counterMethods);
  const picked = signal<string | null>(null);
  const method = () => options().find((option) => option.value === picked()) ?? options()[0];

  // A payment whose answer was lost resumes as it was sent, even after leaving the page.
  const scope = `visit:${props.appointmentId}`;
  const pending = signal(unresolvedAttempts.get<VisitDraft>(scope) ?? null);
  const busy = signal<"pay" | "check" | null>(null);
  const failure = signal<string | null>(pending() ? t("money.uncertain.message") : null);
  const registerClosed = signal(false);
  const collected = signal<number | null>(null);
  let key = newKey();
  const edited = () => {
    key = newKey();
    failure.set(null);
    registerClosed.set(false);
  };

  // One charge collects every receipt: any of them answers for it.
  const charged = signal<string | null>(null);
  const terminalReceipt = () =>
    charged() ?? visit()?.paymentReview?.allocations[0]?.receiptId ?? null;
  const terminal = resource(
    () => (options().some((option) => option.counter?.terminal) ? terminalReceipt() : null),
    async (id, { signal: abort }) => (await requireApi().commerce.terminalCharge(id, abort)).charge,
  );
  const waiting = () => terminal()?.status === "waiting";
  effect(() => {
    if (!waiting()) return;
    const timer = setInterval(() => void terminal.refetch(), 2000);
    cleanup(() => clearInterval(timer));
  });
  let watched: string | null = null;
  effect(() => {
    const charge = terminal();
    if (charge?.status === "waiting") watched = charge.id;
    if (charge?.status !== "approved" || charge.id !== watched) return;
    watched = null;
    // Outside the effect: it writes the signals other screens listen to.
    const timer = setTimeout(() => {
      // A charge sent from one receipt collects only that one.
      if (charge.visitAppointmentId) done(charge.amountCents);
      else moneyChanged();
    }, 0);
    cleanup(() => clearTimeout(timer));
  });

  const review = () => visit()?.paymentReview ?? null;
  const total = () => pending()?.draft.totalCents ?? review()?.totalCents ?? null;
  const sends = () => !pending() && method()?.counter?.terminal === true;

  function done(cents: number) {
    unresolvedAttempts.settle(scope);
    pending.set(null);
    key = newKey();
    failure.set(null);
    collected.set(cents);
    Haptics.notification("success");
    moneyChanged();
    appointmentsChanged();
  }

  function refused(error: unknown) {
    Haptics.notification("error");
    key = newKey();
    registerClosed.set(error instanceof ApiError && /Open the cash register/i.test(error.message));
    failure.set(moneyFailure(error));
  }

  async function send() {
    const target = method()?.counter;
    const reviewed = review();
    if (busy() || !target || !reviewed) return;
    busy.set("pay");
    failure.set(null);
    try {
      const charge = await requireApi().commerce.chargeVisitTerminal(props.appointmentId, {
        counterMethodId: target.id,
        reviewToken: reviewed.token,
        idempotencyKey: key,
      });
      Haptics.impact("light");
      key = newKey();
      charged.set(charge.checkoutId);
      terminal.mutate(charge);
    } catch (error) {
      refused(error);
      // With a lost answer the terminal may already have it: its state says so.
      if (isAmbiguous(error)) {
        charged.set(reviewed.allocations[0]?.receiptId ?? null);
        void terminal.refetch();
      } else void visit.refetch();
    } finally {
      busy.set(null);
    }
  }

  async function pay() {
    if (busy()) return;
    const chosen = method();
    const reviewed = review();
    const attempt = pending();
    if (!attempt && (!chosen || !reviewed)) return;
    busy.set("pay");
    let sent = attempt;
    if (!sent && chosen && reviewed) {
      const { action } = await AlertDialog.show({
        title: t("money.tender.confirmTitle", { amount: euros(reviewed.totalCents) }),
        description: t("money.tender.confirmMessage", { method: chosen.label }),
        actions: [
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
          { id: "pay", label: t("money.tender.confirm") },
        ],
      });
      if (action !== "pay") {
        busy.set(null);
        return;
      }
      sent = {
        key,
        draft: {
          input: {
            method: chosen.method as VisitPaymentInput["method"],
            // Without an identifier the server uses its built-in cash or card.
            ...(chosen.counter ? { counterMethodId: chosen.counter.id } : {}),
            reviewToken: reviewed.token,
            idempotencyKey: key,
          },
          totalCents: reviewed.totalCents,
          label: chosen.label,
        },
      };
    }
    if (!sent) return;
    failure.set(null);
    try {
      const paid = await requireApi().commerce.payVisit(props.appointmentId, sent.draft.input);
      done(paid.totalCents);
    } catch (error) {
      if (isAmbiguous(error)) {
        Haptics.notification("error");
        unresolvedAttempts.set(scope, sent);
        pending.set(sent);
        failure.set(t("money.uncertain.message"));
      } else {
        unresolvedAttempts.settle(scope);
        pending.set(null);
        refused(error);
        void visit.refetch();
      }
    } finally {
      busy.set(null);
    }
  }

  /** Looks at the visit again: the same review still open means nothing was collected. */
  async function check() {
    const attempt = pending();
    if (busy() || !attempt) return;
    busy.set("check");
    try {
      const latest = await requireApi().commerce.prepareVisit(props.appointmentId);
      visit.mutate(latest);
      if (latest.paymentReview?.token === attempt.draft.input.reviewToken) {
        unresolvedAttempts.settle(scope);
        pending.set(null);
        key = newKey();
        failure.set(t("money.uncertain.notThrough"));
      } else {
        // Something changed, though maybe not by this payment: only its retry can tell.
        failure.set(t("money.visit.retryToKnow"));
      }
    } catch (error) {
      failure.set(moneyFailure(error));
    } finally {
      busy.set(null);
    }
  }

  function terminalChanged(charge: TerminalCharge) {
    charged.set(charge.checkoutId);
    terminal.mutate(charge);
    void visit.refetch();
    moneyChanged();
  }

  return (
    <If
      when={visit()}
      else={
        <If when={visit.error()} else={<Loading />}>
          <ErrorState error={visit.error()} onRetry={visit.refetch} />
        </If>
      }
    >
      {(current) => (
        <Scroll class="flex-1" contentClass="p-4 pb-12" keyboardShouldPersistTaps="handled">
          <SectionTitle>{t("money.visit.appointments")}</SectionTitle>
          <Card>
            <Each of={current().appointments}>
              {(part, index) => (
                <View>
                  <If when={index() > 0}>
                    <Divider />
                  </If>
                  <Row
                    testID={`money-visit-${part().appointmentId}`}
                    title={part().serviceNames.join(" · ")}
                    subtitle={`${part().staffName} · ${formatTime(part().startsAt, displayLocale(), timeZone())}`}
                    trailing={
                      <Text class="text-base text-foreground">{partState(current(), part())}</Text>
                    }
                    onPress={
                      part().receipt && !pending()
                        ? () => nav.push({ kind: "money.receipt", id: part().receipt?.id ?? "" })
                        : undefined
                    }
                  />
                </View>
              )}
            </Each>
            <If when={total() !== null && collected() === null}>
              <Divider />
              <View class="py-1">
                <TotalRow
                  strong
                  testID="money-visit-total"
                  label={t("money.receipt.balance")}
                  value={euros(total() ?? 0)}
                />
              </View>
            </If>
          </Card>
          <If when={total() !== null && collected() === null}>
            <Text class="px-1 pt-2 text-sm text-muted-foreground">{t("money.visit.help")}</Text>
          </If>

          <View class="gap-4 pt-4">
            <If when={collected() !== null}>
              <Banner
                tone="success"
                text={t("money.visit.collected", { amount: euros(collected() ?? 0) })}
              />
            </If>
            <If when={!review() && !pending() && collected() === null && !waiting()}>
              <Banner
                tone="info"
                text={t(
                  current().appointments.some(
                    (part) =>
                      part.status !== "cancelled" &&
                      !part.settledExternally &&
                      part.receipt?.status === "open",
                  )
                    ? "money.visit.notTogether"
                    : "money.visit.nothingDue",
                )}
              />
            </If>
            <If when={collected() === null ? terminal() : null}>
              {(charge) => (
                <If when={charge().status !== "approved" && charge().status !== "resolved"}>
                  <TerminalStatus charge={charge()} onChanged={terminalChanged} />
                </If>
              )}
            </If>
            <If when={failure()}>
              <Banner tone="danger" text={failure() ?? ""} />
            </If>
            <If when={registerClosed() && permissions()?.manageCash}>
              <ActionButton
                tone="secondary"
                label={t("money.register.open")}
                onPress={() => nav.push({ kind: "money.register" })}
              />
            </If>
            <If when={capabilities() && total() !== null && collected() === null && !waiting()}>
              <SectionTitle>{t("money.tender.title")}</SectionTitle>
              <If
                when={pending()}
                else={
                  <MethodChoice
                    options={options()}
                    value={method()?.value ?? ""}
                    onChange={(value) => {
                      picked.set(value);
                      edited();
                    }}
                  />
                }
              >
                {(attempt) => (
                  <Text class="text-base font-medium text-foreground">{attempt().draft.label}</Text>
                )}
              </If>
              <If when={!pending() && method()?.method === "external_card"}>
                <Text class="text-sm text-muted-foreground">
                  {t(sends() ? "money.terminal.hint" : "money.tender.cardHint")}
                </Text>
              </If>
              <ActionButton
                testID="money-visit-pay"
                label={
                  pending()
                    ? t("money.uncertain.retry")
                    : t(sends() ? "money.terminal.send" : "money.tender.pay", {
                        amount: euros(total() ?? 0),
                      })
                }
                busy={busy() === "pay"}
                disabled={busy() !== null}
                onPress={() => void (sends() ? send() : pay())}
              />
              <If when={sends()}>
                <ActionButton
                  testID="money-visit-manual"
                  tone="ghost"
                  label={t("money.terminal.manual")}
                  disabled={busy() !== null}
                  onPress={() => void pay()}
                />
              </If>
              <If when={pending()}>
                <ActionButton
                  testID="money-visit-check"
                  tone="secondary"
                  label={t("money.uncertain.check")}
                  busy={busy() === "check"}
                  disabled={busy() !== null}
                  onPress={() => void check()}
                />
              </If>
            </If>
          </View>
        </Scroll>
      )}
    </If>
  );
}
