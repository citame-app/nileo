/**
 * One receipt (ticket): its lines and totals, how it was paid, and what can still happen to it:
 * charge what is due (cash with change, card recorded on the terminal, a gift card, split across
 * several tenders), set a variable price, refund a payment, void an unpaid receipt. The API
 * computes every amount; the page only shows them and sends cents with an idempotency key.
 */
import { ApiError } from "@sob/api-client";
import {
  type Checkout,
  type CheckoutPrices,
  type CounterPaymentMethod,
  giftCardCodeSchema,
  type StartPaymentInput,
  type TerminalCharge,
} from "@sob/contracts";
import { cleanup, effect, resource, Scroll, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { appointmentsChanged } from "../../data/changes";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime, sentenceCase } from "../../format";
import { useNav } from "../../nav";
import { breakdownLines, taxName } from "../../tax";
import {
  ActionButton,
  Card,
  Divider,
  ErrorState,
  Loading,
  Pill,
  type PillTone,
  Row,
  Screen,
  SectionTitle,
} from "../../ui/kit";
import { CareAlert } from "../clients/CareAlert";
import { StaffChoice, type StaffOption, team } from "../staff-choice";
import { isAmbiguous, moneyFailure } from "./errors";
import {
  centsText,
  euros,
  moneyChanged,
  newKey,
  onMoneyChanged,
  parseCents,
  payableCents,
  refundableCents,
  unresolvedAttempts,
  unresolvedPayment,
} from "./money";
import { AmountInput, Banner, FIELD, Field, MoneyPage, TotalRow } from "./parts";
import { PassRedeem, RewardRedeem } from "./Redeem";
import { FullInvoice, OpenOnWeb, StockReturn } from "./ReceiptExtras";
import { canRevise, SaleDraft } from "./SaleDraft";
import { type MethodOption, counterOptions, MethodChoice } from "./MethodChoice";
import { methodLabel } from "./method";
import { TerminalStatus } from "./Terminal";

type Payment = Checkout["payments"][number];
type Refund = Checkout["refunds"][number];
/** "cash", "external_card", "gift_card", or `counter:<id>` for one of the salon's methods. */
type Tender = string;
/** A charge in doubt, as the tender form held it, and the payments the receipt had then. */
type PayDraft = {
  method: Tender;
  amount: string;
  given: string;
  code: string;
  change: number | null;
  payments: number;
};
/** Equal parts a balance can be charged in, each with its own method. */
const SPLIT_PARTS = [1, 2, 3, 4];

/** A refund in doubt, as the form held it, and the payment's refunds then. */
type RefundDraft = {
  amount: string;
  reason: string;
  refunds: number;
  /** For a pass or membership sold here: the unused visits it gives back, as quoted. */
  passQuote?: PassQuote;
};
type PassQuote = { periodId: string; generation: string; unitCount: number };

export function ReceiptPage(props: { id: string }) {
  return (
    <MoneyPage testID="money-receipt" title={t("money.receipt.title")}>
      <Screen>
        <ReceiptBody id={props.id} />
      </Screen>
    </MoneyPage>
  );
}

export function receiptStatusLabel(status: Checkout["status"]): string {
  switch (status) {
    case "open":
      return t("money.status.open");
    case "paid":
      return t("money.status.paid");
    case "partially_refunded":
      return t("money.status.partiallyRefunded");
    case "refunded":
      return t("money.status.refunded");
    case "void":
      return t("money.status.void");
  }
}

export function receiptStatusTone(status: Checkout["status"]): PillTone {
  switch (status) {
    case "open":
      return "warning";
    case "paid":
      return "success";
    case "partially_refunded":
    case "refunded":
      return "accent";
    case "void":
      return "neutral";
  }
}

/** The receipt itself, for a page of its own or under the appointment it charges. */
export function ReceiptBody(props: { id: string }) {
  /** Changing a receipt replaces it: the new one takes its place on this page. */
  const replaced = signal<{ from: string; id: string } | null>(null);
  const revising = signal(false);
  const receiptId = () => {
    const next = replaced();
    return next?.from === props.id ? next.id : props.id;
  };
  const receipt = resource(
    () => receiptId(),
    (id, { signal: abort }) => requireApi().commerce.get(id, "admin", abort),
  );
  const capabilities = resource(() => requireApi().commerce.capabilities("admin"));
  const invoices = resource(
    () => (receipt()?.fulfilledAt ? `${receiptId()}:${receipt()?.refunds.length ?? 0}` : null),
    async (_key, { signal: abort }) =>
      requireApi()
        .fiscal.checkout("admin", receiptId(), abort)
        .catch(() => null),
  );
  /** The amount sent to a card terminal or cash machine, while it matters. */
  const terminal = resource(
    () => (capabilities()?.counterMethods?.some((method) => method.terminal) ? receiptId() : null),
    async (id, { signal: abort }) => (await requireApi().commerce.terminalCharge(id, abort)).charge,
  );
  const waitingTerminal = () => terminal()?.status === "waiting" && receipt()?.status === "open";
  onMoneyChanged(() => receipt.refetch());
  /** The change to hand back after the last cash payment, shown until another action. */
  const change = signal<number | null>(null);
  const failure = signal<string | null>(null);
  const voiding = signal(false);
  const refunding = signal<Payment | null>(null);

  // A payment at the bank settles elsewhere: look again every few seconds until it does.
  effect(() => {
    const current = receipt();
    if (!current?.payments.some((p) => p.status === "pending")) return;
    const timer = setInterval(() => void receipt.refetch(), 3000);
    cleanup(() => clearInterval(timer));
  });

  // The terminal's answer reaches the server: look until it does, then show the paid receipt.
  effect(() => {
    if (!waitingTerminal()) return;
    const timer = setInterval(() => void terminal.refetch(), 2000);
    cleanup(() => clearInterval(timer));
  });
  let recorded: string | null = null;
  effect(() => {
    const payment = terminal()?.status === "approved" ? (terminal()?.paymentId ?? null) : null;
    if (!payment || payment === recorded) return;
    recorded = payment;
    if (receipt()?.payments.some((row) => row.id === payment)) return;
    Haptics.notification("success");
    // Outside the effect: it writes the signals other screens listen to.
    const timer = setTimeout(() => changed(), 0);
    cleanup(() => clearTimeout(timer));
  });

  /** The bank's page collects online: that one opens in the browser, from the web receipt. */
  const paysOnline = (current: Checkout) =>
    current.status === "open" &&
    payableCents(current) > 0 &&
    (capabilities()?.card === true || capabilities()?.bizum === true);
  const members = team();
  const canAssign = () =>
    (capabilities()?.permissions?.manageCommissions ?? permissions()?.manageCommissions) === true;
  const canRefund = () => receipt()?.canRefund ?? permissions()?.refunds === true;

  async function voidReceipt(current: Checkout) {
    const { action } = await AlertDialog.show({
      title: t("money.receipt.voidTitle"),
      description: t("money.receipt.voidMessage", { amount: euros(current.totalCents) }),
      actions: [
        { id: "keep", label: t("money.receipt.keep"), role: "cancel" },
        { id: "void", label: t("money.receipt.void"), role: "destructive" },
      ],
    });
    if (action !== "void") return;
    voiding.set(true);
    failure.set(null);
    try {
      const updated = await requireApi().commerce.void(current.id, "admin");
      receipt.mutate(updated);
      Haptics.notification("success");
      moneyChanged();
      appointmentsChanged();
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
      void receipt.refetch();
    } finally {
      voiding.set(false);
    }
  }

  function changed(updated?: Checkout) {
    if (updated) receipt.mutate(updated);
    else void receipt.refetch();
    void invoices.refetch();
    moneyChanged();
    appointmentsChanged();
  }

  return (
    <If
      when={receipt()}
      else={
        <If when={receipt.error()} else={<Loading />}>
          <ErrorState error={receipt.error()} onRetry={receipt.refetch} />
        </If>
      }
    >
      {(current) => (
        <If
          when={revising() && canRevise(current())}
          else={
            <Scroll class="flex-1" contentClass="p-4 pb-12" keyboardShouldPersistTaps="handled">
              <View class="gap-2 pb-2">
                <Pill
                  label={receiptStatusLabel(current().status)}
                  tone={receiptStatusTone(current().status)}
                />
                <Text testID="money-receipt-total" class="text-3xl font-semibold text-foreground">
                  {euros(current().totalCents)}
                </Text>
                <Text class="text-sm text-muted-foreground">
                  {sentenceCase(formatDateTime(current().createdAt, displayLocale(), timeZone()))} ·
                  #{current().id.slice(-8)}
                </Text>
              </View>

              <If when={current().status === "open"}>
                <CareAlert clientId={current().clientId} class="mt-3" />
              </If>

              <If when={change() !== null && change() !== 0}>
                <View class="pt-3">
                  <View class="items-center gap-1 rounded-(--radius-xl) bg-success-soft p-4">
                    <Text class="text-sm text-success-fg">{t("money.tender.changeDue")}</Text>
                    <Text testID="money-change-due" class="text-3xl font-semibold text-success-fg">
                      {euros(change() ?? 0)}
                    </Text>
                  </View>
                </View>
              </If>

              <SectionTitle>{t("money.receipt.lines")}</SectionTitle>
              <Card>
                <Each of={current().lines} key={(line) => line.id}>
                  {(line, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        title={line().description}
                        subtitle={
                          typeof line().adjustedFromCents === "number"
                            ? t("money.revise.before", {
                                amount: euros(line().adjustedFromCents ?? 0),
                              })
                            : line().quantity > 1
                              ? t("money.receipt.quantity", {
                                  count: line().quantity,
                                  price: euros(line().unitAmountCents),
                                })
                              : undefined
                        }
                        trailing={
                          <Text class="text-base text-foreground">
                            {line().pricePending
                              ? t("money.receipt.pricePending")
                              : euros(line().quantity * line().unitAmountCents)}
                          </Text>
                        }
                      />
                      <If when={isCredited(line()) ? members() : null}>
                        {(people) => (
                          <LineStaff
                            receipt={current()}
                            line={line()}
                            team={people()}
                            canAssign={canAssign() && current().status !== "void"}
                            onSaved={(updated) => changed(updated)}
                          />
                        )}
                      </If>
                    </View>
                  )}
                </Each>
              </Card>

              <Card class="mt-3 py-2">
                <If when={current().externalBalance}>
                  {(balance) => (
                    <TotalRow
                      label={t("money.receipt.paidInBooksy")}
                      value={euros(balance().paidInBooksyCents)}
                    />
                  )}
                </If>
                <If when={current().discountCents > 0}>
                  <TotalRow
                    label={t("money.receipt.discount")}
                    value={`−${euros(current().discountCents)}`}
                  />
                </If>
                <If when={current().reward && current().reward?.state !== "released"}>
                  <TotalRow
                    label={t("money.receipt.reward", { name: current().reward?.name ?? "" })}
                    value={`−${euros(current().reward?.discountCents ?? 0)}`}
                  />
                </If>
                <If when={current().tipCents > 0}>
                  <TotalRow label={t("money.receipt.tip")} value={euros(current().tipCents)} />
                </If>
                <If when={current().taxCents > 0}>
                  <TotalRow
                    label={
                      invoices()?.invoices[0]
                        ? t("money.receipt.taxNamed", {
                            tax: taxName(invoices()?.invoices[0]?.taxRegime),
                          })
                        : t("money.receipt.tax")
                    }
                    value={euros(current().taxCents)}
                  />
                </If>
                <TotalRow
                  strong
                  label={t("money.receipt.total")}
                  value={euros(current().totalCents)}
                />
                <If when={current().paidCents > 0}>
                  <TotalRow label={t("money.receipt.paid")} value={euros(current().paidCents)} />
                </If>
                <If when={current().refundedCents > 0}>
                  <TotalRow
                    label={t("money.receipt.refunded")}
                    value={`−${euros(current().refundedCents)}`}
                  />
                </If>
                <If when={current().status === "open"}>
                  <TotalRow
                    strong
                    testID="money-receipt-balance"
                    label={t("money.receipt.balance")}
                    value={euros(current().balanceCents)}
                  />
                </If>
              </Card>

              <If when={canRevise(current()) && !waitingTerminal()}>
                <ActionButton
                  testID="money-revise"
                  class="mt-3"
                  tone="secondary"
                  label={t("money.revise.open")}
                  onPress={() => revising.set(true)}
                />
              </If>

              <View class="gap-3 pt-4">
                <If when={capabilities()?.environment === "test"}>
                  <Banner tone="warning" text={t("money.receipt.testMode")} />
                </If>
                <If when={current().overpaidCents > 0}>
                  <Banner
                    tone="danger"
                    text={t("money.receipt.overpaid", { amount: euros(current().overpaidCents) })}
                  />
                </If>
                <If when={current().payments.some((p) => p.status === "pending")}>
                  <Banner tone="info" text={t("money.receipt.bankPending")} />
                </If>
                <If when={current().payments.some((p) => p.status === "reconciliation")}>
                  <Banner tone="danger" text={t("money.receipt.review")} />
                </If>
                <If
                  when={
                    current().status === "open" &&
                    current().balanceCents > 0 &&
                    payableCents(current()) === 0 &&
                    !current().lines.some((line) => line.pricePending)
                  }
                >
                  <Banner tone="info" text={t("money.receipt.notDue")} />
                </If>
                <If when={failure()}>
                  <Banner tone="danger" text={failure() ?? ""} />
                </If>
              </View>

              <If
                when={
                  current().status === "open" &&
                  current().lines.some((line) => line.pricePending) &&
                  !unresolvedPayment(current())
                }
              >
                <PricesForm receipt={current()} onSaved={changed} onStale={() => changed()} />
              </If>

              <If
                when={
                  current().status === "open" &&
                  current().clientId &&
                  !current().reward &&
                  !unresolvedPayment(current()) &&
                  current().payments.length === 0 &&
                  current().lines.some(isCredited)
                }
              >
                <RewardRedeem
                  receipt={current()}
                  onApplied={(updated) => {
                    failure.set(null);
                    changed(updated);
                  }}
                />
              </If>

              <If
                when={
                  current().status === "open" &&
                  payableCents(current()) > 0 &&
                  !waitingTerminal() &&
                  !unresolvedPayment(current()) &&
                  !current().reward &&
                  current().appointmentId &&
                  current().clientId &&
                  !current().externalBalance
                }
              >
                <PassRedeem
                  receipt={current()}
                  onPaid={() => {
                    change.set(null);
                    failure.set(null);
                    changed();
                  }}
                />
              </If>

              <If when={terminal()}>
                {(charge) => (
                  <If when={current().status === "open" || charge().status === "unrecorded"}>
                    <TerminalStatus
                      charge={charge()}
                      onChanged={(updated) => {
                        terminal.mutate(updated);
                        changed();
                      }}
                    />
                  </If>
                )}
              </If>

              <If
                when={
                  current().status === "open" &&
                  payableCents(current()) > 0 &&
                  !waitingTerminal() &&
                  !unresolvedPayment(current())
                }
              >
                <TenderForm
                  receipt={current()}
                  giftCards={
                    capabilities()?.giftCards === true &&
                    !current().externalBalance &&
                    !current().lines.some((line) => line.kind === "gift_card")
                  }
                  counterMethods={capabilities()?.counterMethods}
                  onSent={(charge) => {
                    failure.set(null);
                    if (charge) terminal.mutate(charge);
                    else void terminal.refetch();
                  }}
                  onPaid={(given) => {
                    change.set(given);
                    failure.set(null);
                    changed();
                  }}
                />
              </If>

              <If when={current().payments.length > 0}>
                <SectionTitle>{t("money.receipt.payments")}</SectionTitle>
                <Card>
                  <Each of={current().payments}>
                    {(payment, index) => (
                      <View>
                        <If when={index() > 0}>
                          <Divider />
                        </If>
                        <Row
                          testID={`money-payment-${payment().id}`}
                          title={`${methodLabel(payment().method, payment().methodLabel)} · ${euros(payment().amountCents)}`}
                          subtitle={paymentState(current(), payment())}
                          trailing={
                            <If
                              when={
                                canRefund() &&
                                ["succeeded", "reconciliation"].includes(payment().status) &&
                                refundableCents(current(), payment().id) > 0 &&
                                (!current().lines[0]?.passPeriodId ||
                                  current().refundReviewGeneration)
                              }
                            >
                              <ActionButton
                                testID={`money-refund-${payment().id}`}
                                tone="ghost"
                                label={t("money.refund.action")}
                                onPress={() => refunding.set(payment())}
                              />
                            </If>
                          }
                        />
                      </View>
                    )}
                  </Each>
                </Card>
              </If>

              <If when={current().refunds.length > 0}>
                <SectionTitle>{t("money.receipt.refunds")}</SectionTitle>
                <Card>
                  <Each of={current().refunds}>
                    {(refund, index) => (
                      <View>
                        <If when={index() > 0}>
                          <Divider />
                        </If>
                        <RefundRow
                          refund={refund()}
                          canManage={canRefund()}
                          onChanged={() => changed()}
                        />
                      </View>
                    )}
                  </Each>
                </Card>
              </If>

              <If when={invoices()}>
                {(fiscal) => (
                  <If when={fiscal().enabled}>
                    <SectionTitle>{t("money.receipt.invoices")}</SectionTitle>
                    <Card>
                      <If
                        when={fiscal().invoices.length > 0}
                        else={
                          <Row
                            title={
                              fiscal().pending
                                ? t("money.receipt.invoicePending")
                                : t("money.receipt.noInvoice")
                            }
                          />
                        }
                      >
                        <Each of={fiscal().invoices}>
                          {(invoice, index) => (
                            <View>
                              <If when={index() > 0}>
                                <Divider />
                              </If>
                              <Row
                                title={invoice().number}
                                subtitle={
                                  invoice().refundId
                                    ? t("money.receipt.correctiveInvoice")
                                    : invoice().recipient
                                      ? t("money.receipt.fullInvoice")
                                      : t("money.receipt.simplifiedInvoice")
                                }
                                trailing={
                                  <Text class="text-base text-foreground">
                                    {euros(Math.abs(invoice().totalCents))}
                                  </Text>
                                }
                              />
                              <View class="gap-0.5 px-4 pb-3">
                                <Each of={breakdownLines(invoice(), displayLocale())}>
                                  {(line) => (
                                    <Text
                                      testID={`money-invoice-tax-${invoice().id}-${line().key}`}
                                      class="text-sm text-muted-foreground"
                                    >
                                      {line().text}
                                    </Text>
                                  )}
                                </Each>
                              </View>
                            </View>
                          )}
                        </Each>
                      </If>
                    </Card>
                    <If when={fiscal().canIssueFull}>
                      <FullInvoice
                        receiptId={current().id}
                        onIssued={() => void invoices.refetch()}
                      />
                    </If>
                  </If>
                )}
              </If>

              <If
                when={
                  permissions()?.writeInventory &&
                  current().fulfilledAt &&
                  current().lines.some((line) => line.kind === "product")
                }
              >
                <StockReturn receipt={current()} />
              </If>

              <If when={capabilities()?.receiptFooter}>
                {(footer) => (
                  <Text
                    testID="money-receipt-footer"
                    class="px-1 pt-4 text-center text-sm text-muted-foreground"
                  >
                    {footer()}
                  </Text>
                )}
              </If>

              <If when={current().status !== "void"}>
                <ReceiptEmail id={current().id} />
                <OpenOnWeb
                  receiptId={current().id}
                  label={t(paysOnline(current()) ? "money.web.pay" : "money.web.print")}
                  hint={t(paysOnline(current()) ? "money.web.payHint" : "money.web.printHint")}
                />
              </If>

              <If
                when={
                  current().status === "open" &&
                  !current().protection &&
                  !current().payments.some((p) => p.status !== "failed")
                }
              >
                <ActionButton
                  testID="money-void"
                  class="mt-6"
                  tone="danger"
                  label={t("money.receipt.void")}
                  busy={voiding()}
                  onPress={() => void voidReceipt(current())}
                />
              </If>

              <Sheet
                open={refunding() !== null}
                onOpenChange={(event) => {
                  if (!event.open) refunding.set(null);
                }}
                closeOnSwipe
                accessibilityLabel={t("money.refund.title")}
                popupClass="max-h-[90%] rounded-t-(--radius-xl) bg-card"
                backdropClass="bg-black/40"
              >
                <If when={refunding()}>
                  {(payment) => (
                    <RefundForm
                      receipt={current()}
                      payment={payment()}
                      onClose={() => refunding.set(null)}
                      onDone={(refund) => {
                        refunding.set(null);
                        change.set(null);
                        Haptics.notification("success");
                        failure.set(
                          refund.status === "requested" ? t("money.refund.requestedNotice") : null,
                        );
                        changed();
                      }}
                    />
                  )}
                </If>
              </Sheet>
            </Scroll>
          }
        >
          <SaleDraft
            receipt={current()}
            onCancel={() => revising.set(false)}
            onCreated={(id) => {
              replaced.set({ from: props.id, id });
              revising.set(false);
              failure.set(null);
              change.set(null);
            }}
          />
        </If>
      )}
    </If>
  );
}

type Line = Checkout["lines"][number];

/** A professional is credited with services, products and free lines, not with a gift card. */
export const isCredited = (line: Pick<Line, "kind">) =>
  ["service", "product", "custom"].includes(line.kind);

/** Who did a line, and a way to correct it: for commissions and reports, never amounts. */
function LineStaff(props: {
  receipt: Checkout;
  line: Line;
  team: (StaffOption & { active: boolean })[];
  canAssign: boolean;
  onSaved: (updated: Checkout) => void;
}) {
  const editing = signal(false);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const current = () => props.line.staffId ?? props.receipt.staffId ?? null;
  const name = () =>
    props.team.find((member) => member.id === current())?.displayName ??
    t("money.assign.unassigned");

  async function assign(staffId: string | null) {
    if (!staffId || busy()) return;
    if (staffId === current()) {
      editing.set(false);
      return;
    }
    busy.set(true);
    failure.set(null);
    try {
      const updated = await requireApi().commerce.reassignLines(props.receipt.id, {
        lines: [{ id: props.line.id, staffId }],
      });
      Haptics.notification("success");
      editing.set(false);
      props.onSaved(updated);
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-2 px-4 pb-2">
      <If
        when={props.canAssign}
        else={<Text class="pb-1 text-sm text-muted-foreground">{name()}</Text>}
      >
        <Button
          testID={`money-line-staff-${props.line.id}`}
          accessibilityLabel={t("money.assign.changeFor", { name: props.line.description })}
          accessibilityState={{ expanded: editing() }}
          onPress={() => {
            failure.set(null);
            editing.set(!editing());
          }}
          class="-mx-2 min-h-11 flex-row items-center justify-between gap-3 rounded-(--radius-md) px-2 active:bg-muted"
        >
          <Text class="flex-1 text-sm text-muted-foreground">{name()}</Text>
          <Text class="text-sm font-medium text-accent-text">
            {t(editing() ? "money.assign.close" : "money.assign.change")}
          </Text>
        </Button>
      </If>
      <If when={editing()}>
        <StaffChoice
          testID={`money-assign-${props.line.id}`}
          label={t("money.sale.lineStaff")}
          staff={props.team.filter((member) => member.active)}
          value={current()}
          disabled={busy()}
          onChange={(id) => void assign(id)}
        />
        <Text class="text-sm text-muted-foreground">{t("money.assign.help")}</Text>
      </If>
      <If when={failure()}>
        <Banner tone="danger" text={failure() ?? ""} />
      </If>
    </View>
  );
}

/** Sends the receipt (with its invoice, when there is one) to the client or to any address. */
function ReceiptEmail(props: { id: string }) {
  const email = signal<string | null>(null);
  const busy = signal(false);
  const result = signal<{ tone: "success" | "danger"; text: string } | null>(null);
  const recipient = resource(
    () => props.id,
    (id) =>
      requireApi()
        .commerce.receiptRecipient(id)
        .catch(() => ({ email: null })),
  );
  const address = () => email() ?? recipient()?.email ?? "";

  async function send() {
    if (busy()) return;
    const value = address().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      result.set({ tone: "danger", text: t("money.email.invalid") });
      return;
    }
    busy.set(true);
    result.set(null);
    try {
      const queued = await requireApi().commerce.emailReceipt(props.id, value);
      Haptics.notification("success");
      result.set({ tone: "success", text: t("money.email.sent", { email: queued.email }) });
    } catch (error) {
      Haptics.notification("error");
      result.set({
        tone: "danger",
        text: error instanceof ApiError ? t("money.email.error") : moneyFailure(error),
      });
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-3 pt-4">
      <SectionTitle>{t("money.email.title")}</SectionTitle>
      <Field label={t("money.email.address")}>
        <Input
          testID="money-receipt-email"
          accessibilityLabel={t("money.email.address")}
          value={address()}
          onChange={(event) => {
            email.set(event.value);
            result.set(null);
          }}
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={254}
          class={FIELD}
        />
      </Field>
      <If when={result()}>{(message) => <Banner tone={message().tone} text={message().text} />}</If>
      <ActionButton
        testID="money-receipt-email-send"
        tone="secondary"
        label={t("money.email.send")}
        busy={busy()}
        onPress={() => void send()}
      />
    </View>
  );
}

function paymentState(receipt: Checkout, payment: Payment): string {
  const refunded = receipt.refunds
    .filter((r) => r.paymentId === payment.id && r.status === "succeeded")
    .reduce((sum, r) => sum + r.amountCents, 0);
  const when = formatDateTime(payment.createdAt, displayLocale(), timeZone());
  if (refunded >= payment.amountCents) return `${t("money.payment.refunded")} · ${when}`;
  if (refunded > 0)
    return `${t("money.payment.partlyRefunded", { amount: euros(refunded) })} · ${when}`;
  switch (payment.status) {
    case "succeeded":
      return `${t("money.payment.succeeded")} · ${when}`;
    case "pending":
      return t("money.payment.pending");
    case "failed":
      return t("money.payment.failed");
    case "reconciliation":
      return t("money.payment.review");
  }
}

/** Charging what is due: one tender at a time, so a split payment is several in a row. */
function TenderForm(props: {
  receipt: Checkout;
  giftCards: boolean;
  /** The salon's enabled counter methods; older servers send none and get cash and card. */
  counterMethods?: CounterPaymentMethod[];
  onPaid: (change: number | null) => void;
  /** The amount went to a terminal; null when its answer was lost and must be looked up. */
  onSent: (charge: TerminalCharge | null) => void;
}) {
  const nav = useNav();
  // A charge whose answer was lost resumes as it was sent, even after leaving the receipt.
  const scope = `pay:${props.receipt.id}`;
  const pending = unresolvedAttempts.get<PayDraft>(scope);
  const method = signal<Tender>(pending?.draft.method ?? "cash");
  /** Null: the whole balance (what is due follows the receipt). */
  const amount = signal<string | null>(pending?.draft.amount ?? null);
  const given = signal(pending?.draft.given ?? "");
  const code = signal(pending?.draft.code ?? "");
  const busy = signal<"pay" | "check" | null>(null);
  const failure = signal<string | null>(pending ? t("money.uncertain.message") : null);
  const registerClosed = signal(false);
  /** The last charge may have gone through: only the same one can be retried, or checked. */
  const uncertain = signal(pending !== undefined);
  // One key per intent: kept across a retry of the same charge, new once anything changes.
  let key = pending?.key ?? newKey();
  const edited = () => {
    if (uncertain()) return;
    key = newKey();
    failure.set(null);
    registerClosed.set(false);
  };

  const due = () => payableCents(props.receipt);
  const amountText = () => amount() ?? centsText(due());
  const charge = () => parseCents(amountText());
  const givenCents = () => (given().trim() ? parseCents(given()) : null);
  const changeCents = () => {
    const pay = charge();
    const cash = givenCents();
    return pay !== null && cash !== null && cash >= pay ? cash - pay : null;
  };

  const options = (): MethodOption[] => [
    ...counterOptions(props.counterMethods),
    ...(props.giftCards
      ? [
          {
            value: "gift_card",
            label: t("money.method.giftCard"),
            method: "gift_card" as const,
          },
        ]
      : []),
  ];
  const chosen = () => options().find((option) => option.value === method());
  /** The stored method of the chosen tender: the kind decides it for counter methods. */
  const tender = () => chosen()?.method ?? "cash";
  // The first offered method is the default when the server lists the salon's methods.
  effect(() => {
    const first = options()[0]?.value;
    if (!pending && first && !options().some((option) => option.value === method()))
      method.set(first);
  });

  function invalid(): string | null {
    const cents = charge();
    if (cents === null || cents <= 0) return t("money.tender.amountInvalid");
    if (cents > due()) return t("money.tender.amountTooHigh", { amount: euros(due()) });
    if (tender() === "cash" && given().trim()) {
      const cash = givenCents();
      if (cash === null) return t("money.tender.givenInvalid");
      if (cash < cents) return t("money.tender.givenTooLow");
    }
    if (method() === "gift_card" && !giftCardCodeSchema.safeParse(code()).success)
      return t("money.tender.codeInvalid");
    return null;
  }

  const sends = () => chosen()?.counter?.terminal === true && !uncertain();

  /** `toTerminal`: the device charges the amount; otherwise it was collected already. */
  async function pay(toTerminal: boolean) {
    if (busy()) return;
    const problem = invalid();
    if (problem) {
      failure.set(problem);
      Haptics.notification("error");
      return;
    }
    const cents = charge() ?? 0;
    const change = tender() === "cash" && !toTerminal ? changeCents() : null;
    // Busy from the confirmation on: a second tap cannot ask (and charge) twice.
    busy.set("pay");
    const connected = toTerminal ? chosen()?.counter : undefined;
    if (connected) {
      failure.set(null);
      try {
        const charge = await requireApi().commerce.chargeTerminal(props.receipt.id, {
          counterMethodId: connected.id,
          amountCents: cents,
          idempotencyKey: key,
        });
        Haptics.impact("light");
        settled();
        props.onSent(charge);
      } catch (error) {
        Haptics.notification("error");
        failure.set(moneyFailure(error));
        // With a lost answer the terminal may already have it: the receipt says so.
        if (isAmbiguous(error)) props.onSent(null);
        else key = newKey();
      } finally {
        busy.set(null);
      }
      return;
    }
    const { action } = await AlertDialog.show({
      title: t("money.tender.confirmTitle", { amount: euros(cents) }),
      description:
        change !== null && change > 0
          ? t("money.tender.confirmCashChange", { change: euros(change) })
          : t("money.tender.confirmMessage", { method: chosen()?.label ?? "" }),
      actions: [
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
        { id: "pay", label: t("money.tender.confirm") },
      ],
    });
    if (action !== "pay") {
      busy.set(null);
      return;
    }
    failure.set(null);
    try {
      const counterMethod = chosen()?.counter;
      const input: StartPaymentInput = {
        method: tender(),
        amountCents: cents,
        idempotencyKey: key,
        ...(counterMethod ? { counterMethodId: counterMethod.id } : {}),
        ...(method() === "gift_card" ? { giftCardCode: giftCardCodeSchema.parse(code()) } : {}),
      };
      await requireApi().commerce.pay(props.receipt.id, input, "admin");
      Haptics.notification("success");
      settled();
      props.onPaid(change);
    } catch (error) {
      Haptics.notification("error");
      // A refused charge is a new attempt next time; a lost answer retries with the same key.
      if (isAmbiguous(error)) {
        if (!uncertain())
          unresolvedAttempts.set<PayDraft>(scope, {
            key,
            draft: {
              method: method(),
              amount: amountText(),
              given: given(),
              code: code(),
              change,
              payments: props.receipt.payments.length,
            },
          });
        uncertain.set(true);
        failure.set(t("money.uncertain.message"));
        return;
      }
      if (uncertain()) {
        unresolvedAttempts.settle(scope);
        uncertain.set(false);
      }
      key = newKey();
      registerClosed.set(
        error instanceof ApiError && /Open the cash register/i.test(error.message),
      );
      failure.set(moneyFailure(error));
    } finally {
      busy.set(null);
    }
  }

  function settled() {
    unresolvedAttempts.settle(scope);
    uncertain.set(false);
    key = newKey();
    amount.set(null);
    given.set("");
    code.set("");
  }

  /** Looks at the receipt again: a new payment means the lost charge went through. */
  async function check() {
    const attempt = unresolvedAttempts.get<PayDraft>(scope);
    if (busy() || !attempt) return;
    busy.set("check");
    try {
      const latest = await requireApi().commerce.get(props.receipt.id, "admin");
      settled();
      if (latest.payments.length > attempt.draft.payments) {
        failure.set(null);
        Haptics.notification("success");
        props.onPaid(attempt.draft.change);
      } else failure.set(t("money.uncertain.notThrough"));
    } catch (error) {
      failure.set(moneyFailure(error));
    } finally {
      busy.set(null);
    }
  }

  return (
    <View class="gap-4 pt-2">
      <SectionTitle>{t("money.tender.title")}</SectionTitle>
      <MethodChoice
        options={options()}
        value={method()}
        onChange={(value) => {
          if (uncertain()) return;
          method.set(value);
          edited();
        }}
      />
      <Field
        label={t("money.tender.amount")}
        hint={
          charge() !== null && (charge() ?? 0) < due()
            ? t("money.tender.splitHint", { amount: euros(due() - (charge() ?? 0)) })
            : undefined
        }
      >
        <AmountInput
          testID="money-tender-amount"
          label={t("money.tender.amount")}
          value={amountText()}
          readonly={uncertain()}
          onChange={(value) => {
            amount.set(value);
            edited();
          }}
        />
      </Field>
      <If when={!uncertain() && due() > 1}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-sm text-muted-foreground">{t("money.tender.split")}</Text>
          <Each of={SPLIT_PARTS}>
            {(count) => {
              const cents = () => Math.ceil(due() / count());
              const picked = () => charge() === cents();
              return (
                <Button
                  testID={`money-tender-split-${count()}`}
                  accessibilityLabel={
                    count() === 1
                      ? t("money.tender.splitAll")
                      : t("money.tender.splitPart", { count: count(), amount: euros(cents()) })
                  }
                  accessibilityState={{ selected: picked() }}
                  onPress={() => {
                    amount.set(count() === 1 ? null : centsText(cents()));
                    edited();
                  }}
                  class={`h-11 min-w-11 items-center justify-center rounded-(--radius-lg) border px-3 ${
                    picked() ? "border-primary bg-muted" : "border-input bg-card active:bg-muted"
                  }`}
                >
                  <Text class="text-sm font-medium text-foreground">
                    {count() === 1 ? t("money.tender.splitAll") : `1/${count()}`}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>
      <If when={tender() === "cash" && !sends()}>
        <Field label={t("money.tender.given")} hint={t("money.tender.givenHint")}>
          <AmountInput
            testID="money-tender-given"
            label={t("money.tender.given")}
            value={given()}
            placeholder={amountText()}
            readonly={uncertain()}
            onChange={(value) => {
              given.set(value);
              edited();
            }}
          />
        </Field>
        <If when={changeCents() !== null}>
          <View class="flex-row items-center justify-between rounded-(--radius-lg) bg-muted px-4 py-3">
            <Text class="text-base text-foreground">{t("money.tender.change")}</Text>
            <Text testID="money-tender-change" class="text-xl font-semibold text-foreground">
              {euros(changeCents() ?? 0)}
            </Text>
          </View>
        </If>
      </If>
      <If when={method() === "gift_card"}>
        <Field label={t("money.tender.code")}>
          <Input
            testID="money-tender-code"
            accessibilityLabel={t("money.tender.code")}
            value={code()}
            readonly={uncertain()}
            onChange={(event) => {
              code.set(event.value);
              edited();
            }}
            autoCapitalize="characters"
            autoCorrect={false}
            maxLength={80}
            placeholder="SOB…"
            class={FIELD}
          />
        </Field>
      </If>
      <If when={sends()}>
        <Text class="text-sm text-muted-foreground">{t("money.terminal.hint")}</Text>
      </If>
      <If when={tender() === "external_card" && !sends()}>
        <Text class="text-sm text-muted-foreground">{t("money.tender.cardHint")}</Text>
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
      <ActionButton
        testID="money-tender-pay"
        label={
          uncertain()
            ? t("money.uncertain.retry")
            : t(sends() ? "money.terminal.send" : "money.tender.pay", {
                amount: euros(charge() ?? 0),
              })
        }
        busy={busy() === "pay"}
        disabled={busy() !== null}
        onPress={() => void pay(sends())}
      />
      <If when={sends()}>
        <ActionButton
          testID="money-tender-manual"
          tone="ghost"
          label={t("money.terminal.manual")}
          disabled={busy() !== null}
          onPress={() => void pay(false)}
        />
      </If>
      <If when={uncertain()}>
        <ActionButton
          testID="money-tender-check"
          tone="secondary"
          label={t("money.uncertain.check")}
          busy={busy() === "check"}
          disabled={busy() !== null}
          onPress={() => void check()}
        />
      </If>
    </View>
  );
}

/** Final amounts for services priced "from" or on consultation, before anything is charged. */
function PricesForm(props: {
  receipt: Checkout;
  onSaved: (updated: Checkout) => void;
  onStale: () => void;
}) {
  const lines = () => props.receipt.lines.filter((line) => line.pricePending);
  const values = signal<Record<string, string>>(
    Object.fromEntries(
      props.receipt.lines
        .filter((line) => line.pricePending)
        .map((line) => [
          line.id,
          line.minimumUnitAmountCents ? centsText(line.minimumUnitAmountCents) : "",
        ]),
    ),
  );
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function save() {
    const prices: CheckoutPrices["lines"] = [];
    for (const line of lines()) {
      const cents = parseCents(values()[line.id] ?? "");
      if (cents === null || cents < (line.minimumUnitAmountCents ?? 0)) {
        failure.set(
          t("money.prices.invalid", {
            service: line.description,
            amount: euros(line.minimumUnitAmountCents ?? 0),
          }),
        );
        Haptics.notification("error");
        return;
      }
      prices.push({ id: line.id, unitAmountCents: cents });
    }
    busy.set(true);
    failure.set(null);
    try {
      const updated = await requireApi().commerce.finalizePrices(props.receipt.id, {
        version: props.receipt.pricingVersion ?? 1,
        lines: prices,
      });
      Haptics.notification("success");
      props.onSaved(updated);
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
      if (error instanceof ApiError && error.status === 409) props.onStale();
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-3 pt-2">
      <SectionTitle>{t("money.prices.title")}</SectionTitle>
      <Text class="text-sm text-muted-foreground">{t("money.prices.hint")}</Text>
      <Each of={lines()}>
        {(line) => (
          <Field
            label={line().description}
            hint={
              line().minimumUnitAmountCents
                ? t("money.prices.from", { amount: euros(line().minimumUnitAmountCents ?? 0) })
                : undefined
            }
          >
            <AmountInput
              testID={`money-price-${line().id}`}
              label={line().description}
              value={values()[line().id] ?? ""}
              onChange={(value) => values.set({ ...values(), [line().id]: value })}
            />
          </Field>
        )}
      </Each>
      <If when={failure()}>
        <Banner tone="danger" text={failure() ?? ""} />
      </If>
      <ActionButton
        testID="money-prices-save"
        tone="secondary"
        label={t("money.prices.save")}
        busy={busy()}
        onPress={() => void save()}
      />
    </View>
  );
}

function refundStateLabel(refund: Refund): string {
  if (refund.cancelledAt) return t("money.refund.cancelled");
  switch (refund.status) {
    case "succeeded":
      return t("money.refund.done");
    case "requested":
      return t("money.refund.requested");
    case "dispatched":
      return t("money.refund.dispatched");
    case "failed":
      return t("money.refund.failed");
    case "reconciliation":
      return t("money.refund.review");
  }
}

/** A refund made; a bank refund still to send can be sent or cancelled from here. */
function RefundRow(props: { refund: Refund; canManage: boolean; onChanged: () => void }) {
  const busy = signal<"execute" | "cancel" | null>(null);
  const failure = signal<string | null>(null);

  async function act(kind: "execute" | "cancel") {
    const amount = euros(props.refund.amountCents);
    const { action } = await AlertDialog.show({
      title: kind === "execute" ? t("money.refund.sendTitle") : t("money.refund.cancelTitle"),
      description:
        kind === "execute"
          ? t("money.refund.sendMessage", { amount })
          : t("money.refund.cancelMessage", { amount }),
      actions: [
        { id: "back", label: t("money.receipt.keep"), role: "cancel" },
        {
          id: "go",
          label: kind === "execute" ? t("money.refund.send") : t("money.refund.cancel"),
          role: kind === "cancel" ? "destructive" : undefined,
        },
      ],
    });
    if (action !== "go") return;
    busy.set(kind);
    failure.set(null);
    try {
      const api = requireApi().commerce;
      await (kind === "execute"
        ? api.executeRefund(props.refund.id)
        : api.cancelRefund(props.refund.id));
      Haptics.notification("success");
      props.onChanged();
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
      props.onChanged();
    } finally {
      busy.set(null);
    }
  }

  return (
    <View>
      <Row
        title={`${euros(props.refund.amountCents)} · ${props.refund.reason}`}
        subtitle={`${refundStateLabel(props.refund)} · ${formatDateTime(props.refund.createdAt, displayLocale(), timeZone())}`}
      />
      <If
        when={props.canManage && props.refund.status === "requested" && !props.refund.cancelledAt}
      >
        <View class="flex-row gap-3 px-4 pb-3">
          <ActionButton
            class="flex-1"
            label={t("money.refund.send")}
            busy={busy() === "execute"}
            disabled={busy() !== null}
            onPress={() => void act("execute")}
          />
          <ActionButton
            class="flex-1"
            tone="secondary"
            label={t("money.refund.cancel")}
            busy={busy() === "cancel"}
            disabled={busy() !== null}
            onPress={() => void act("cancel")}
          />
        </View>
      </If>
      <If when={failure()}>
        <View class="px-4 pb-3">
          <Banner tone="danger" text={failure() ?? ""} />
        </View>
      </If>
    </View>
  );
}

/** How much of a payment to give back, and why (the API keeps the reason in the audit). */
function RefundForm(props: {
  receipt: Checkout;
  payment: Payment;
  onClose: () => void;
  onDone: (refund: Refund) => void;
}) {
  const maximum = refundableCents(props.receipt, props.payment.id);
  // A pass covers the whole visit: its refund is all of it.
  const whole = props.payment.method === "package" || props.payment.method === "membership";
  // A refund whose answer was lost resumes as it was sent when the sheet opens again.
  const scope = `refund:${props.payment.id}`;
  const pending = unresolvedAttempts.get<RefundDraft>(scope);
  const amount = signal(pending?.draft.amount ?? centsText(maximum));
  const reason = signal(pending?.draft.reason ?? "");
  const busy = signal<"refund" | "check" | null>(null);
  const failure = signal<string | null>(pending ? t("money.uncertain.message") : null);
  /** The last refund may have gone through: only the same one can be retried, or checked. */
  const uncertain = signal(pending !== undefined);
  // Selling a pass is refunded by its unused visits, at the amount the API quotes.
  const periodId = props.receipt.lines[0]?.passPeriodId;
  const generation = props.receipt.refundReviewGeneration;
  const units = signal("0");
  const unitCount = () => (/^\d{1,4}$/.test(units().trim()) ? Number(units()) : null);
  const quote = resource(
    () => (periodId && !uncertain() ? unitCount() : null),
    (count) => requireApi().passes.refundQuote(periodId ?? "", props.payment.id, count),
  );
  let key = pending?.key ?? newKey();
  const edited = () => {
    if (uncertain()) return;
    key = newKey();
    failure.set(null);
  };
  const refundsOf = (receipt: Checkout) =>
    receipt.refunds.filter((refund) => refund.paymentId === props.payment.id);

  async function submit() {
    if (busy()) return;
    // A retry sends what was sent, even if the refundable amount moved meanwhile.
    const attempt = unresolvedAttempts.get<RefundDraft>(scope);
    const quoted = periodId && !uncertain() ? quote() : undefined;
    if (periodId && !uncertain() && (!quoted || quoted.unitCount !== unitCount()))
      return fail(quote.error() ? moneyFailure(quote.error()) : t("money.refund.quoteWait"));
    const passQuote =
      attempt?.draft.passQuote ??
      (periodId && generation && quoted
        ? { periodId, generation, unitCount: quoted.unitCount }
        : undefined);
    const cents = quoted
      ? quoted.amountCents
      : whole && !uncertain()
        ? maximum
        : parseCents(amount());
    if (cents === null || cents <= 0) return fail(t("money.refund.amountInvalid"));
    if (cents > maximum) return fail(t("money.refund.amountTooHigh", { amount: euros(maximum) }));
    if (reason().trim().length < 3) return fail(t("money.refund.reasonRequired"));
    const bank = props.payment.method === "online_card" || props.payment.method === "online_bizum";
    // Busy from the confirmation on: a second tap cannot ask (and refund) twice.
    busy.set("refund");
    const { action } = await AlertDialog.show({
      title: t("money.refund.confirmTitle", { amount: euros(cents) }),
      description: bank
        ? t("money.refund.confirmBank")
        : props.payment.method === "cash"
          ? t("money.refund.confirmCash")
          : t("money.refund.confirmMessage", { method: methodLabel(props.payment.method) }),
      actions: [
        { id: "back", label: t("common.cancel"), role: "cancel" },
        { id: "refund", label: t("money.refund.confirm"), role: "destructive" },
      ],
    });
    if (action !== "refund") {
      busy.set(null);
      return;
    }
    failure.set(null);
    try {
      const refund = await requireApi().commerce.refund(props.payment.id, {
        amountCents: cents,
        reason: reason().trim(),
        idempotencyKey: key,
        ...(passQuote ? { passQuote } : {}),
      });
      unresolvedAttempts.settle(scope);
      props.onDone(refund);
    } catch (error) {
      Haptics.notification("error");
      // A refused refund is a new attempt next time; a lost answer retries with the same key.
      if (isAmbiguous(error)) {
        if (!uncertain())
          unresolvedAttempts.set<RefundDraft>(scope, {
            key,
            draft: {
              amount: centsText(cents),
              reason: reason(),
              refunds: refundsOf(props.receipt).length,
              ...(passQuote ? { passQuote } : {}),
            },
          });
        amount.set(centsText(cents));
        uncertain.set(true);
        failure.set(t("money.uncertain.message"));
        return;
      }
      if (uncertain()) {
        unresolvedAttempts.settle(scope);
        uncertain.set(false);
      }
      key = newKey();
      if (periodId) void quote.refetch();
      failure.set(moneyFailure(error));
    } finally {
      busy.set(null);
    }
  }

  /** Looks at the receipt again: a new refund of this payment means the lost one went through. */
  async function check() {
    const attempt = unresolvedAttempts.get<RefundDraft>(scope);
    if (busy() || !attempt) return;
    busy.set("check");
    try {
      const latest = refundsOf(await requireApi().commerce.get(props.receipt.id, "admin"));
      unresolvedAttempts.settle(scope);
      uncertain.set(false);
      key = newKey();
      const done = latest.length > attempt.draft.refunds ? latest[latest.length - 1] : undefined;
      if (done) props.onDone(done);
      else failure.set(t("money.uncertain.notThrough"));
    } catch (error) {
      failure.set(moneyFailure(error));
    } finally {
      busy.set(null);
    }
  }

  function fail(message: string) {
    failure.set(message);
    Haptics.notification("error");
  }

  return (
    <Scroll contentClass="gap-4 p-5 pb-8" keyboardShouldPersistTaps="handled">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Text class="text-xl font-display font-semibold text-foreground">{t("money.refund.title")}</Text>
      <Text class="text-sm text-muted-foreground">
        {t("money.refund.of", {
          method: methodLabel(props.payment.method),
          amount: euros(props.payment.amountCents),
          maximum: euros(maximum),
        })}
      </Text>
      <If when={periodId && !uncertain()}>
        <Field label={t("money.refund.units")} hint={t("money.refund.unitsHint")}>
          <Input
            testID="money-refund-units"
            accessibilityLabel={t("money.refund.units")}
            value={units()}
            onChange={(event) => {
              units.set(event.value);
              edited();
            }}
            keyboardType="number-pad"
            maxLength={4}
            class={FIELD}
          />
        </Field>
        <If when={quote()?.accessFee}>
          <Text class="text-sm text-muted-foreground">{t("money.refund.feeHint")}</Text>
        </If>
      </If>
      <Field label={t("money.refund.amount")}>
        <AmountInput
          testID="money-refund-amount"
          label={t("money.refund.amount")}
          value={
            uncertain()
              ? amount()
              : periodId
                ? centsText(quote()?.amountCents ?? 0)
                : whole
                  ? centsText(maximum)
                  : amount()
          }
          readonly={whole || Boolean(periodId) || uncertain()}
          onChange={(value) => {
            amount.set(value);
            edited();
          }}
        />
      </Field>
      <Field label={t("money.refund.reason")}>
        <Input
          testID="money-refund-reason"
          accessibilityLabel={t("money.refund.reason")}
          value={reason()}
          readonly={uncertain()}
          onChange={(event) => {
            reason.set(event.value);
            edited();
          }}
          placeholder={t("money.refund.reasonPlaceholder")}
          maxLength={300}
          class={FIELD}
        />
      </Field>
      <If when={failure()}>
        <Banner tone="danger" text={failure() ?? ""} />
      </If>
      <ActionButton
        testID="money-refund-submit"
        tone="danger"
        label={uncertain() ? t("money.uncertain.retry") : t("money.refund.submit")}
        busy={busy() === "refund"}
        disabled={busy() !== null}
        onPress={() => void submit()}
      />
      <If when={uncertain()}>
        <ActionButton
          testID="money-refund-check"
          tone="secondary"
          label={t("money.uncertain.check")}
          busy={busy() === "check"}
          disabled={busy() !== null}
          onPress={() => void check()}
        />
      </If>
      <ActionButton tone="ghost" label={t("common.cancel")} onPress={props.onClose} />
    </Scroll>
  );
}
