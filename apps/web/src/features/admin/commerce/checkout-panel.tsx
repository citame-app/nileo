import type { CommerceMode } from "@sob/api-client";
import { ApiError } from "@sob/api-client";
import {
  type Checkout,
  COUNTER_KIND_METHOD,
  giftCardCodeSchema,
  type HostedPaymentForm,
  type StartPaymentInput,
  type UserRole,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button, buttonClasses } from "~/components/ui/button";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { PlusIcon } from "~/components/ui/icons";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { CheckoutInvoices } from "~/features/fiscal/checkout-invoices";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { cn } from "~/lib/cn";
import { dateFormatter, formatMoney } from "~/lib/format";
import { salonQuery } from "~/lib/queries";
import { CareAlert } from "../clients/care/care-alert";
import { cashDrawersKey } from "./cash-drawers";
import { ChainTender } from "./chain-tender";
import { CheckoutPricesForm } from "./checkout-prices";
import { invalidateCommerce } from "./invalidate";
import { MethodIcon } from "./method-icon";
import { centsInput, inputCents } from "./money";
import { PassPurchaseRefund, PassTender } from "./pass-tender";
import { paymentMethodName } from "./payment-method";
import { printReceipt, receiptNumber } from "./print-receipt";
import { AssignSale, ReceiptEmail } from "./receipt-actions";
import { canRevise, ReviseCheckout } from "./revise-checkout";
import { RewardReceipt, RewardTender } from "./reward-tender";
import { StockReturn } from "./stock-return";
import { TerminalChargeStatus, terminalChargeKey } from "./terminal-charge";

export function CheckoutPanel({
  id,
  mode,
  role,
  bankPaymentId,
  viewerScope,
  onReplaced,
}: {
  id: string;
  mode: CommerceMode;
  role: UserRole;
  bankPaymentId?: string;
  viewerScope?: string;
  /** Lets an unpaid appointment receipt be changed; the new receipt takes its place. */
  onReplaced?: (id: string) => void;
}) {
  const { t, locale, timeZone } = useI18n();
  const queries = useQueryClient();
  const online = useOnline();
  const sale = useQuery({
    queryKey: ["commerce", mode, "checkout", id, viewerScope],
    queryFn: ({ signal }) => api().commerce.get(id, mode, signal),
    refetchOnMount: "always",
    refetchInterval: (query) =>
      query.state.data?.payments.some((p) => p.status === "pending") ||
      query.state.data?.refunds.some((r) => r.status === "dispatched")
        ? 3000
        : false,
  });
  const salon = useQuery(salonQuery);
  const capabilities = useQuery({
    queryKey: ["commerce", mode, "capabilities"],
    queryFn: () => api().commerce.capabilities(mode),
  });
  const [amount, setAmount] = useState<string | null>(null);
  const [selectedMethod, setMethod] = useState<string>(mode === "client" ? "online_card" : "");
  const [giftCode, setGiftCode] = useState("");
  const [giftCodeError, setGiftCodeError] = useState(false);
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [bankForm, setBankForm] = useState<{
    paymentId: string;
    value: HostedPaymentForm;
  } | null>(null);
  const [error, setError] = useState(false);
  const [drawerClosedError, setDrawerClosedError] = useState(false);
  const [tendered, setTendered] = useState("");
  const [revising, setRevising] = useState(false);
  const [amountError, setAmountError] = useState(false);
  // Cash needs an open drawer; only a positive "none open" disables it (unknown keeps it).
  const drawers = useQuery({
    queryKey: cashDrawersKey,
    queryFn: () => api().commerce.cashDrawers(),
    enabled: mode === "admin",
    retry: false,
  });
  const canManageCash = drawers.isSuccess;
  const cashClosed = drawerClosedError || (drawers.isSuccess && drawers.data.sessions.length === 0);
  // Counter methods configured in Settings; older servers only offer cash and card.
  const counterMethods =
    mode === "admin"
      ? (capabilities.data?.counterMethods ?? [
          {
            id: "cash",
            builtin: "cash" as const,
            name: null,
            kind: "cash" as const,
            enabled: true,
          },
          {
            id: "external_card",
            builtin: "external_card" as const,
            name: null,
            kind: "card" as const,
            enabled: true,
          },
        ])
      : [];
  const hasTerminal = counterMethods.some((item) => "terminal" in item && item.terminal);
  const terminal = useQuery({
    queryKey: terminalChargeKey(id),
    queryFn: ({ signal }) => api().commerce.terminalCharge(id, signal),
    enabled: hasTerminal,
    refetchInterval: (query) => (query.state.data?.charge?.status === "waiting" ? 1500 : false),
  });
  const terminalCharge = terminal.data?.charge ?? null;
  // The payment was written by the terminal's answer, not by this screen.
  const settledPayment = terminalCharge?.status === "approved" ? terminalCharge.paymentId : null;
  useEffect(() => {
    if (settledPayment) void invalidateCommerce(queries);
  }, [settledPayment, queries]);
  const counterOptions = counterMethods
    .filter((counter) => counter.enabled)
    .map((counter) => ({
      value: `counter:${counter.id}`,
      label: counter.name ?? paymentMethodName(t, counter.builtin ?? "external_other"),
      method: COUNTER_KIND_METHOD[counter.kind],
      counterMethodId: capabilities.data?.counterMethods ? counter.id : undefined,
      terminal: "terminal" in counter && counter.terminal === true,
    }));
  const options = [
    ...counterOptions,
    ...(capabilities.data?.card
      ? [{ value: "online_card", label: t("commerce.online_card") }]
      : []),
    ...(capabilities.data?.bizum
      ? [{ value: "online_bizum", label: t("commerce.online_bizum") }]
      : []),
    ...(capabilities.data?.giftCards &&
    !sale.data?.externalBalance &&
    !sale.data?.lines.some((line) => line.kind === "gift_card")
      ? [{ value: "gift_card", label: t("commerce.gift_card") }]
      : []),
  ];
  const optionDisabled = (option: (typeof options)[number]) =>
    cashClosed && "method" in option && option.method === "cash";
  const selected = options.some(
    (option) => option.value === selectedMethod && !optionDisabled(option),
  )
    ? selectedMethod
    : (options.find((option) => !optionDisabled(option))?.value ??
      options[0]?.value ??
      selectedMethod);
  const counter = counterOptions.find((option) => option.value === selected);
  const method = (counter?.method ?? selected) as StartPaymentInput["method"];
  const pay = useMutation({
    mutationFn: (amountCents: number) =>
      api().commerce.pay(
        id,
        {
          method,
          ...(counter?.counterMethodId ? { counterMethodId: counter.counterMethodId } : {}),
          amountCents,
          idempotencyKey: requestKey,
          ...(method === "gift_card" ? { giftCardCode: giftCardCodeSchema.parse(giftCode) } : {}),
        },
        mode,
      ),
    onSuccess: (result) => {
      setError(false);
      setBankForm(result.form ? { paymentId: result.payment.id, value: result.form } : null);
      if (result.payment.status !== "pending") {
        setAmount(null);
        setGiftCode("");
        setRequestKey(crypto.randomUUID());
      }
      void invalidateCommerce(queries);
    },
    onError: (failure) => {
      setError(true);
      // The server refuses cash without an open drawer: say so instead of a generic failure.
      if (
        method === "cash" &&
        failure instanceof ApiError &&
        failure.code === "invalid_state" &&
        /cash register/i.test(failure.message)
      ) {
        setDrawerClosedError(true);
        void drawers.refetch();
      }
    },
  });
  const sendToTerminal = useMutation({
    mutationFn: (amountCents: number) =>
      api().commerce.chargeTerminal(id, {
        counterMethodId: counter?.counterMethodId ?? "",
        amountCents,
        idempotencyKey: requestKey,
      }),
    onSuccess: (charge) => {
      setAmount(null);
      setRequestKey(crypto.randomUUID());
      queries.setQueryData(terminalChargeKey(id), { charge });
    },
  });
  const resume = useMutation({
    mutationFn: (paymentId: string) => api().commerce.continueBankPayment(id, paymentId, mode),
    onSuccess: (value, paymentId) => setBankForm({ paymentId, value }),
    onError: () => void invalidateCommerce(queries),
  });
  const voidSale = useMutation({
    mutationFn: () => api().commerce.void(id, mode),
    onSuccess: () => {
      setBankForm(null);
      void invalidateCommerce(queries);
    },
  });
  if (sale.isPending || (sale.isFetching && !sale.isFetchedAfterMount))
    return <Skeleton className="h-72" />;
  if (sale.isError) return <ErrorState error={sale.error} onRetry={() => void sale.refetch()} />;
  const order = sale.data;
  const unresolved = order.lines.some((line) => line.pricePending);
  const payableCents =
    unresolved && order.protection?.state !== "pending"
      ? 0
      : (order.payableCents ?? order.balanceCents);
  const money = (value: number) => formatMoney(value, order.currency, locale);
  const canRefund = capabilities.data?.permissions?.refunds ?? role === "owner";
  const clientPurchase =
    mode === "client" &&
    order.lines.some((line) =>
      ["gift_card", "package_purchase", "membership_period"].includes(line.kind),
    );
  const canReturn = capabilities.data?.permissions?.writeInventory ?? role === "owner";
  const pending = order.payments.some((p) => p.status === "pending");
  const pendingBank = order.payments.find(
    (p) =>
      p.status === "pending" &&
      (!bankPaymentId || p.id === bankPaymentId) &&
      p.amountCents <= payableCents &&
      p.order &&
      !p.merchantInitiated &&
      ((p.method === "online_card" && capabilities.data?.card) ||
        (p.method === "online_bizum" && capabilities.data?.bizum)),
  );
  const form = bankForm?.paymentId === pendingBank?.id ? bankForm?.value : undefined;
  const refundedFor = (id: string) =>
    order.refunds
      .filter((r) => r.paymentId === id && r.status === "succeeded")
      .reduce((sum, r) => sum + r.amountCents, 0);
  const refundableFor = (id: string, amount: number) =>
    Math.max(
      0,
      amount -
        order.refunds
          .filter((r) => r.paymentId === id && r.status !== "failed")
          .reduce((sum, r) => sum + r.amountCents, 0),
    );
  const waitingTerminal = terminalCharge?.status === "waiting" && order.status === "open";
  const enteredCents = inputCents(amount ?? centsInput(payableCents, locale));
  const amountLabel =
    enteredCents !== null && enteredCents > 0 ? money(enteredCents) : money(payableCents);
  const changeTender = () => {
    setRequestKey(crypto.randomUUID());
    setError(false);
    sendToTerminal.reset();
  };
  /** The amount in cents once every field of the payment is valid. */
  const checkedAmount = () => {
    if (enteredCents === null || enteredCents <= 0 || enteredCents > payableCents) {
      setAmountError(true);
      return null;
    }
    setAmountError(false);
    if (method === "gift_card" && !giftCardCodeSchema.safeParse(giftCode).success) {
      setGiftCodeError(true);
      return null;
    }
    setGiftCodeError(false);
    return enteredCents;
  };
  const review = order.payments.some(
    (p) => p.status === "reconciliation" && refundedFor(p.id) < p.amountCents,
  );
  if (revising && onReplaced && canRevise(order))
    return (
      <ReviseCheckout
        order={order}
        tipsEnabled={capabilities.data?.tipsEnabled ?? true}
        onCancel={() => setRevising(false)}
        onDone={(revised) => {
          setRevising(false);
          onReplaced(revised);
        }}
      />
    );
  return (
    <section
      aria-label={t("commerce.receipt")}
      className="space-y-6 rounded-xl border border-line bg-surface p-4 sm:p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-heading">{t("commerce.receipt")}</h2>
          <p className="text-sm text-muted" title={order.id}>
            {t("commerce.receiptNumber", { number: receiptNumber(order.id) })}
          </p>
        </div>
        <p
          role="status"
          className="rounded-full bg-accent-soft px-3 py-1 text-sm font-semibold text-accent-soft-fg"
        >
          {t(`commerce.status.${order.status}`)}
        </p>
      </div>
      {mode === "admin" && order.status === "open" && <CareAlert clientId={order.clientId} />}
      {(mode === "admin" || clientPurchase) &&
        order.status === "open" &&
        !order.protection &&
        !order.payments.some((p) => p.status !== "failed") && (
          <details>
            <summary className="cursor-pointer py-2 font-medium">
              {t(clientPurchase ? "passes.cancelPurchase" : "inventory.void")}
            </summary>
            <p className="my-2 text-sm text-muted">
              {t(clientPurchase ? "passes.cancelPurchaseHelp" : "inventory.voidHelp")}
            </p>
            <Button
              variant="secondary"
              disabled={!online || voidSale.isPending}
              onClick={() => voidSale.mutate()}
            >
              {t(clientPurchase ? "passes.cancelPurchase" : "inventory.void")}
            </Button>
            {voidSale.isError && <p role="alert">{t("inventory.error")}</p>}
          </details>
        )}
      {mode === "admin" &&
        canReturn &&
        order.fulfilledAt &&
        order.lines.some((line) => line.kind === "product") && <StockReturn checkout={order} />}
      <ul className="divide-y divide-line">
        {order.lines.map((line) => (
          <li key={line.id} className="flex justify-between gap-3 py-3">
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">
              {line.description}
              <span className="ml-2 text-muted">× {line.quantity}</span>
            </span>
            <span className="shrink-0 whitespace-nowrap font-medium">
              {line.pricePending
                ? t("services.price.variable")
                : money(line.quantity * line.unitAmountCents)}
            </span>
          </li>
        ))}
      </ul>
      <dl className="space-y-2 border-t border-line pt-4">
        {order.externalBalance && (
          <div className="flex justify-between gap-4">
            <dt className="text-muted">{t("pos.billingReview.previousPayment")}</dt>
            <dd className="font-semibold tabular-nums">
              {money(order.externalBalance.paidInBooksyCents)}
            </dd>
          </div>
        )}
        {(
          [
            ["commerce.discount", order.discountCents],
            ["commerce.tip", order.tipCents],
            ["commerce.tax", order.taxCents],
            ["commerce.total", order.totalCents],
            ["commerce.paid", order.paidCents],
            ["commerce.refunded", order.refundedCents],
            ["commerce.balance", order.balanceCents],
          ] as const
        )
          // Zero discounts, tips or refunds are noise; total, paid and balance always show.
          .filter(
            ([key, value]) =>
              value !== 0 ||
              key === "commerce.total" ||
              key === "commerce.paid" ||
              key === "commerce.balance",
          )
          .map(([key, value]) => (
            <div
              key={key}
              className={cn(
                "flex justify-between gap-4",
                key === "commerce.balance" && "border-t border-line pt-2 text-lg",
              )}
            >
              <dt className="text-muted">{t(key)}</dt>
              <dd className="font-semibold tabular-nums">
                {key === "commerce.discount" ? `−${money(value)}` : money(value)}
              </dd>
            </div>
          ))}
      </dl>
      {mode === "admin" && onReplaced && canRevise(order) && !waitingTerminal && (
        <Button variant="secondary" disabled={!online} onClick={() => setRevising(true)}>
          <PlusIcon />
          {t("commerce.revise.open")}
        </Button>
      )}
      {unresolved &&
        (mode === "admin" ? (
          <CheckoutPricesForm
            key={`${order.id}:${order.pricingVersion ?? 1}`}
            order={order}
            disabled={!online || pending || review}
            onSaved={() => {
              void invalidateCommerce(queries);
            }}
            onReload={() => {
              void sale.refetch();
            }}
          />
        ) : (
          <p role="status">{t("services.price.pending")}</p>
        ))}
      <RewardReceipt checkout={order} mode={mode} canRefund={canRefund} />
      {order.status === "open" &&
        order.clientId &&
        !order.reward &&
        !unresolved &&
        !order.payments.length &&
        order.lines.some((line) => ["service", "product", "custom"].includes(line.kind)) && (
          <details className="space-y-3">
            <summary className="cursor-pointer py-2 font-medium">{t("loyalty.title")}</summary>
            <RewardTender checkout={order} mode={mode} />
          </details>
        )}
      {capabilities.data?.environment === "test" && (
        <p className="rounded-md bg-warning-soft p-3 text-sm text-warning-fg">
          {t("commerce.testMode")}
        </p>
      )}
      {order.overpaidCents > 0 && (
        <p role="alert" className="text-danger-fg">
          {t("commerce.overpaid")}: {money(order.overpaidCents)}
        </p>
      )}
      {review && (
        <p role="alert" className="text-danger-fg">
          {t("commerce.review")}
        </p>
      )}
      {payableCents === 0 && order.status === "open" && order.balanceCents > 0 && (
        <p role="status">{t("protection.notDue")}</p>
      )}
      {pending && order.balanceCents > 0 && <p role="status">{t("commerce.pending")}</p>}
      {!pending && order.balanceCents > 0 && order.payments.some((p) => p.status === "failed") && (
        <p role="status">{t("commerce.declined")}</p>
      )}
      {bankPaymentId && pending && !pendingBank && (
        <p role="status">{t("commerce.originalBankUnavailable")}</p>
      )}
      {pendingBank && !form && order.status === "open" && !review && (
        <div className="space-y-2">
          <Button
            type="button"
            disabled={resume.isPending || !online}
            onClick={() => resume.mutate(pendingBank.id)}
          >
            {t("commerce.resumeBank")}
          </Button>
          {resume.isError && <p role="alert">{t("commerce.resumeBankError")}</p>}
        </div>
      )}
      {form && order.status === "open" && !review ? (
        form.method === "GET" ? (
          // Stripe Checkout: a provider page link, validated against checkout.stripe.com.
          <div className="space-y-3">
            <p className="text-sm text-muted">{t("commerce.bankHelp")}</p>
            {online ? (
              <a href={form.action} rel="noopener noreferrer" className={buttonClasses()}>
                {t("commerce.bankSubmit")}
              </a>
            ) : (
              <Button type="button" disabled>
                {t("commerce.bankSubmit")}
              </Button>
            )}
          </div>
        ) : (
          <form method="post" action={form.action} className="space-y-3">
            {Object.entries(form.fields).map(([name, value]) => (
              <input key={name} type="hidden" name={name} value={value} />
            ))}
            <p className="text-sm text-muted">{t("commerce.bankHelp")}</p>
            <Button type="submit" disabled={!online}>
              {t("commerce.bankSubmit")}
            </Button>
          </form>
        )
      ) : null}
      {order.status === "open" &&
        payableCents > 0 &&
        !pending &&
        !review &&
        !form &&
        !order.reward &&
        order.appointmentId &&
        !order.externalBalance &&
        order.clientId &&
        !waitingTerminal &&
        !unresolved && <PassTender checkoutId={order.id} mode={mode} />}
      {mode === "admin" &&
        order.status === "open" &&
        payableCents > 0 &&
        !pending &&
        !review &&
        !form &&
        !order.externalBalance &&
        !unresolved &&
        !waitingTerminal &&
        !order.lines.some((line) => line.kind === "gift_card") && (
          <ChainTender
            checkoutId={order.id}
            clientId={order.clientId ?? null}
            payableCents={payableCents}
          />
        )}
      {terminalCharge &&
        (order.status === "open" || terminalCharge.status === "unrecorded") &&
        !pay.isSuccess && <TerminalChargeStatus charge={terminalCharge} money={money} />}
      {order.status === "open" &&
        payableCents > 0 &&
        !pending &&
        !review &&
        !form &&
        !waitingTerminal && (
          <div>
            {capabilities.isPending ? (
              <Skeleton className="h-20" />
            ) : options.length ? (
              <form
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  const cents = checkedAmount();
                  if (cents === null) return;
                  if (counter?.terminal) sendToTerminal.mutate(cents);
                  else pay.mutate(cents);
                }}
              >
                <TextField
                  label={t("commerce.amount")}
                  inputMode="decimal"
                  value={amount ?? centsInput(payableCents, locale)}
                  onChange={(event) => {
                    setAmount(event.target.value);
                    setAmountError(false);
                    changeTender();
                  }}
                  error={amountError ? t("commerce.amountError") : undefined}
                />
                <fieldset className="space-y-2">
                  <legend className="mb-2 text-sm font-medium">{t("commerce.method")}</legend>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {options.map((option) => {
                      const disabled = optionDisabled(option);
                      return (
                        <label
                          key={option.value}
                          className={cn(
                            "group relative flex min-h-20 cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-line-strong bg-surface px-3 py-3 text-center text-sm font-semibold",
                            "has-[:checked]:border-accent has-[:checked]:bg-accent-soft has-[:checked]:text-accent-soft-fg",
                            "has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-ring",
                            disabled && "cursor-not-allowed border-dashed bg-sunken text-muted",
                          )}
                        >
                          <input
                            type="radio"
                            name={`method-${order.id}`}
                            value={option.value}
                            className="sr-only"
                            checked={selected === option.value}
                            disabled={disabled}
                            onChange={() => {
                              setMethod(option.value);
                              changeTender();
                            }}
                          />
                          <MethodIcon
                            method={"method" in option ? option.method : option.value}
                            label={option.label}
                            terminal={"terminal" in option && option.terminal}
                          />
                          {option.label}
                        </label>
                      );
                    })}
                  </div>
                  {cashClosed && options.some((option) => optionDisabled(option)) && (
                    <OpenDrawerPrompt
                      canOpen={canManageCash}
                      onOpened={() => {
                        setDrawerClosedError(false);
                        setError(false);
                        void drawers.refetch();
                      }}
                    />
                  )}
                </fieldset>
                {method === "cash" && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <TextField
                      label={t("commerce.tendered")}
                      hint={t("commerce.tenderedHint")}
                      inputMode="decimal"
                      value={tendered}
                      onChange={(event) => setTendered(event.target.value)}
                    />
                    <ChangeDue
                      tendered={tendered}
                      dueCents={inputCents(amount ?? centsInput(payableCents, locale))}
                      money={money}
                    />
                  </div>
                )}
                {method === "gift_card" && (
                  <TextField
                    label={t("gift.code")}
                    value={giftCode}
                    autoComplete="off"
                    maxLength={80}
                    onChange={(event) => {
                      setGiftCode(event.target.value);
                      setGiftCodeError(false);
                      setError(false);
                      setRequestKey(crypto.randomUUID());
                    }}
                    error={giftCodeError ? t("gift.invalidCode") : undefined}
                  />
                )}
                {error && !drawerClosedError && (
                  <p role="alert" className="text-danger-fg">
                    {t(method === "gift_card" ? "gift.paymentError" : "commerce.paymentError")}
                  </p>
                )}
                {sendToTerminal.isError && (
                  <p role="alert" className="text-danger-fg">
                    {t("commerce.terminal.sendError")}
                  </p>
                )}
                <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                  {counter?.terminal && (
                    <Button
                      variant="ghost"
                      size="lg"
                      loading={pay.isPending}
                      disabled={
                        sendToTerminal.isPending || !online || (method === "cash" && cashClosed)
                      }
                      onClick={() => {
                        const cents = checkedAmount();
                        if (cents !== null) pay.mutate(cents);
                      }}
                    >
                      {t("commerce.terminal.manual")}
                    </Button>
                  )}
                  <Button
                    type="submit"
                    size="lg"
                    loading={sendToTerminal.isPending || (pay.isPending && !counter?.terminal)}
                    disabled={pay.isPending || !online || (method === "cash" && cashClosed)}
                  >
                    {method === "gift_card"
                      ? t("gift.redeem")
                      : method.startsWith("online_")
                        ? t("commerce.continue")
                        : counter?.terminal
                          ? t("commerce.terminal.send", { amount: amountLabel })
                          : t("commerce.collect", { amount: amountLabel })}
                  </Button>
                </div>
              </form>
            ) : (
              <p>{t("commerce.unavailable")}</p>
            )}
          </div>
        )}
      {order.payments.length > 0 && (
        <div className="space-y-3">
          <h3 className="font-semibold">{t("commerce.history")}</h3>
          {order.payments.map((payment) => (
            <div key={payment.id} className="rounded-lg border border-line p-3">
              <p>
                {payment.merchantInitiated
                  ? t("passes.automaticCharge")
                  : paymentMethodName(t, payment.method, payment.methodLabel)}
                {payment.provider ? ` (${t(`commerce.provider.${payment.provider}`)})` : ""} ·{" "}
                {money(payment.amountCents)}
              </p>
              <p className="text-sm text-muted">
                {refundedFor(payment.id) >= payment.amountCents
                  ? t("commerce.status.refunded")
                  : payment.status === "reconciliation"
                    ? t("commerce.review")
                    : payment.status === "succeeded"
                      ? t("commerce.status.paid")
                      : payment.status === "failed"
                        ? t("commerce.declined")
                        : t("commerce.pending")}
              </p>
              {mode === "admin" &&
                canRefund &&
                ["succeeded", "reconciliation"].includes(payment.status) &&
                refundableFor(payment.id, payment.amountCents) > 0 &&
                (order.lines[0]?.passPeriodId ? (
                  order.refundReviewGeneration && (
                    <PassPurchaseRefund
                      periodId={order.lines[0].passPeriodId}
                      paymentId={payment.id}
                      generation={order.refundReviewGeneration}
                      maximumCents={refundableFor(payment.id, payment.amountCents)}
                    />
                  )
                ) : (
                  <RefundForm
                    paymentId={payment.id}
                    amountCents={refundableFor(payment.id, payment.amountCents)}
                    wholeVisit={payment.method === "package" || payment.method === "membership"}
                  />
                ))}
              {mode === "admin" &&
                canRefund &&
                payment.order &&
                payment.reconcileAfter &&
                Date.now() >= Date.parse(payment.reconcileAfter) && (
                  <PaymentReconciliation paymentId={payment.id} bankOrder={payment.order} />
                )}
            </div>
          ))}
        </div>
      )}
      {order.refunds.length > 0 && (
        <div className="space-y-3">
          {order.refunds.map((refund) => (
            <RefundStatus
              key={refund.id}
              refund={refund}
              chain={order.payments.some((p) => p.id === refund.paymentId && p.method === "chain")}
              owner={mode === "admin" && canRefund}
            />
          ))}
        </div>
      )}
      {order.fulfilledAt && (
        <CheckoutInvoices
          checkoutId={order.id}
          mode={mode}
          footer={capabilities.data?.receiptFooter ?? null}
          refundsKey={order.refunds.map((r) => `${r.id}:${r.status}`).join(",")}
        />
      )}
      {mode === "admin" &&
        order.status !== "void" &&
        (capabilities.data?.permissions?.manageCommissions ?? role === "owner") && (
          <AssignSale order={order} />
        )}
      {mode === "admin" && order.status !== "void" && <ReceiptEmail checkoutId={order.id} />}
      <Button
        variant="secondary"
        onClick={() =>
          printReceipt(
            order,
            locale,
            t,
            timeZone,
            capabilities.data?.receiptFooter ?? null,
            salon.data?.name ?? null,
          )
        }
      >
        {t("commerce.print")}
      </Button>
    </section>
  );
}
function RefundForm({
  paymentId,
  amountCents,
  wholeVisit = false,
}: {
  paymentId: string;
  amountCents: number;
  wholeVisit?: boolean;
}) {
  const { t, locale } = useI18n();
  const queries = useQueryClient();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [key, setKey] = useState(() => crypto.randomUUID());
  const request = useMutation({
    mutationFn: async () => {
      const cents = wholeVisit ? amountCents : inputCents(amount);
      if (cents === null || cents <= 0 || cents > amountCents || reason.trim().length < 3)
        throw new Error("Invalid refund");
      return api().commerce.refund(paymentId, {
        amountCents: cents,
        reason: reason.trim(),
        idempotencyKey: key,
      });
    },
    onSuccess: () => {
      setOpen(false);
      void invalidateCommerce(queries);
    },
  });
  return (
    <div className="mt-3 space-y-3">
      {!open ? (
        <Button
          variant="ghost"
          onClick={() => {
            request.reset();
            setKey(crypto.randomUUID());
            setOpen(true);
          }}
        >
          {t("commerce.refund")}
        </Button>
      ) : (
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            request.mutate();
          }}
        >
          <TextField
            label={t("commerce.refundAmount")}
            inputMode="decimal"
            value={wholeVisit ? centsInput(amountCents, locale) : amount}
            readOnly={wholeVisit}
            onChange={(event) => {
              setAmount(event.target.value);
              request.reset();
              setKey(crypto.randomUUID());
            }}
          />
          <TextField
            label={t("commerce.refundReason")}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              request.reset();
              setKey(crypto.randomUUID());
            }}
          />
          {request.isError && <p role="alert">{t("commerce.paymentError")}</p>}
          <Button type="submit" disabled={request.isPending}>
            {t("commerce.requestRefund")}
          </Button>
        </form>
      )}
    </div>
  );
}
function RefundStatus({
  refund,
  owner,
  chain,
}: {
  chain: boolean;
  refund: Checkout["refunds"][number];
  owner: boolean;
}) {
  const { t, locale, timeZone } = useI18n();
  const queries = useQueryClient();
  const online = useOnline();
  const [confirmCancellation, setConfirmCancellation] = useState(false);
  const [reference, setReference] = useState("");
  const [outcome, setOutcome] = useState("");
  const changed = () => void invalidateCommerce(queries);
  const execute = useMutation({
    mutationFn: () => api().commerce.executeRefund(refund.id),
    onSuccess: changed,
  });
  const reconcile = useMutation({
    mutationFn: () =>
      api().commerce.reconcileRefund(refund.id, {
        outcome: outcome as "succeeded" | "failed",
        reference: reference.trim(),
      }),
    onSuccess: changed,
  });
  const cancellation = useMutation({
    networkMode: "always",
    mutationFn: () => api().commerce.cancelRefund(refund.id),
    onSuccess: () => setConfirmCancellation(false),
    onSettled: () => invalidateCommerce(queries),
  });
  const current = cancellation.data ?? reconcile.data ?? execute.data ?? refund;
  const canManageReservation = owner && current.status === "requested";
  const canReconcile =
    current.status === "reconciliation" ||
    (!chain &&
      current.status === "dispatched" &&
      Date.now() - Date.parse(refund.updatedAt ?? refund.createdAt) >= 60000);
  return (
    <div className="space-y-3 rounded-lg border border-line p-4">
      <p className="font-semibold">
        {t(current.status === "succeeded" ? "commerce.refunded" : "commerce.refund")} ·{" "}
        {formatMoney(current.amountCents, "EUR", locale)}
      </p>
      {(current.status === "requested" || current.cancelledAt) && (
        <p className="text-sm text-muted">
          #{current.id.slice(-8)} · {current.reason}
        </p>
      )}
      <p role="status">
        {t(
          current.cancelledAt
            ? "commerce.refundCancelled"
            : current.status === "succeeded"
              ? "commerce.refundDone"
              : current.status === "requested"
                ? "commerce.refundRequested"
                : current.status === "failed"
                  ? "commerce.refundFailed"
                  : chain
                    ? "commerce.chainRefundPending"
                    : "commerce.refundReview",
        )}
      </p>
      {current.cancelledAt && (
        <time dateTime={current.cancelledAt} className="block text-sm text-muted">
          {dateFormatter(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(
            new Date(current.cancelledAt),
          )}
        </time>
      )}
      {canManageReservation && (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={!online || execute.isPending || cancellation.isPending || confirmCancellation}
            onClick={() => execute.mutate()}
          >
            {t("commerce.sendRefund")}
          </Button>
          <Button
            variant="secondary"
            disabled={!online || execute.isPending || cancellation.isPending}
            onClick={() => {
              cancellation.reset();
              setConfirmCancellation(true);
            }}
          >
            {t("commerce.cancelRefund")}
          </Button>
        </div>
      )}
      {canManageReservation && confirmCancellation && (
        <ConfirmDialog
          open={confirmCancellation}
          onOpenChange={setConfirmCancellation}
          onConfirm={() => {
            if (online && !execute.isPending && !cancellation.isPending) cancellation.mutate();
          }}
          title={t("commerce.cancelRefund")}
          description={t("commerce.cancelRefundHelp", {
            amount: formatMoney(current.amountCents, "EUR", locale),
          })}
          cancelLabel={t("admin.cancel")}
          confirmLabel={t("commerce.cancelRefundConfirm")}
          destructive
          pending={cancellation.isPending}
        >
          <p className="mt-2 break-all text-sm">
            {current.id} · {current.reason}
          </p>
          {cancellation.isError && <p role="alert">{t("commerce.paymentError")}</p>}
        </ConfirmDialog>
      )}
      {owner && canReconcile && (
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (reference.trim().length >= 8 && outcome) reconcile.mutate();
          }}
        >
          <TextField
            label={t("commerce.bankReference")}
            value={reference}
            onChange={(event) => setReference(event.target.value)}
            minLength={8}
            required
          />
          <SelectField
            label={t("commerce.reconcile")}
            value={outcome}
            options={[
              { value: "", label: "—" },
              { value: "succeeded", label: t("commerce.refundSucceeded") },
              { value: "failed", label: t("commerce.refundNotSent") },
            ]}
            onChange={setOutcome}
          />
          <Button
            type="submit"
            disabled={!outcome || reference.trim().length < 8 || reconcile.isPending}
          >
            {t("commerce.reconcile")}
          </Button>
        </form>
      )}
      {(execute.isError || reconcile.isError) && (
        <p role="alert" className="text-danger-fg">
          {t("commerce.paymentError")}
        </p>
      )}
    </div>
  );
}

function PaymentReconciliation({ paymentId, bankOrder }: { paymentId: string; bankOrder: string }) {
  const { t } = useI18n();
  const queries = useQueryClient();
  const online = useOnline();
  const [reference, setReference] = useState("");
  const [outcome, setOutcome] = useState("");
  const reconcile = useMutation({
    networkMode: "always",
    mutationFn: () =>
      api().commerce.reconcilePayment(paymentId, {
        outcome: outcome as "succeeded" | "failed",
        reference: reference.trim(),
      }),
    onSuccess: () => void invalidateCommerce(queries),
  });
  return (
    <form
      aria-label={t("commerce.reconcilePayment")}
      method="post"
      className="mt-3 grid gap-3 sm:grid-cols-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (online && !reconcile.isPending && reference.trim().length >= 8 && outcome)
          reconcile.mutate();
      }}
    >
      <p className="text-sm sm:col-span-2">
        {t("commerce.bankOrder")} · {bankOrder}
      </p>
      <p className="text-sm text-muted sm:col-span-2">{t("commerce.paymentReconcileHelp")}</p>
      <TextField
        label={t("commerce.bankReference")}
        name="reference"
        value={reference}
        onChange={(event) => setReference(event.target.value)}
        minLength={8}
        maxLength={300}
        required
      />
      <SelectField
        label={t("commerce.reconcilePayment")}
        name="outcome"
        required
        value={outcome}
        options={[
          { value: "", label: "—" },
          { value: "succeeded", label: t("commerce.bankPaid") },
          { value: "failed", label: t("commerce.bankNotCharged") },
        ]}
        onChange={setOutcome}
      />
      {reconcile.isError && <p role="alert">{t("commerce.paymentError")}</p>}
      <Button
        type="submit"
        disabled={!online || !outcome || reference.trim().length < 8 || reconcile.isPending}
      >
        {t("commerce.reconcilePayment")}
      </Button>
    </form>
  );
}

/** Change to hand back for a cash payment, from what the client gave. */
function ChangeDue({
  tendered,
  dueCents,
  money,
}: {
  tendered: string;
  dueCents: number | null;
  money: (value: number) => string;
}) {
  const { t } = useI18n();
  const given = tendered.trim() ? inputCents(tendered) : null;
  const change = given !== null && dueCents !== null ? given - dueCents : null;
  return (
    <div className="rounded-lg bg-sunken p-3" aria-live="polite">
      <p className="text-sm text-muted">{t("commerce.change")}</p>
      <p
        className={cn(
          "font-display text-2xl tabular-nums",
          change !== null && change < 0 && "text-danger-fg",
        )}
      >
        {change === null ? "—" : change < 0 ? t("commerce.changeShort") : money(change)}
      </p>
    </div>
  );
}

/** Cash is refused while every drawer is closed: explain it and open one without leaving. */
function OpenDrawerPrompt({ canOpen, onOpened }: { canOpen: boolean; onOpened: () => void }) {
  const { t } = useI18n();
  const queries = useQueryClient();
  const online = useOnline();
  const [opening, setOpening] = useState("0");
  const [openingId, setOpeningId] = useState(() => crypto.randomUUID());
  const open = useMutation({
    mutationFn: () => {
      const cents = inputCents(opening);
      if (cents === null) throw new Error("Invalid opening float");
      return api().commerce.openCash(cents, openingId);
    },
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: cashDrawersKey });
      onOpened();
    },
  });
  return (
    <div
      role="status"
      className="space-y-3 rounded-lg border border-warning-fg/40 bg-warning-soft p-3 text-sm"
    >
      <p className="font-medium text-warning-fg">{t("commerce.cashClosedHint")}</p>
      {canOpen && (
        <div className="flex flex-wrap items-end gap-3">
          <TextField
            label={t("commerce.opening")}
            inputMode="decimal"
            value={opening}
            onChange={(event) => {
              setOpening(event.target.value);
              setOpeningId(crypto.randomUUID());
              open.reset();
            }}
          />
          <Button
            variant="secondary"
            loading={open.isPending}
            disabled={!online}
            onClick={() => open.mutate()}
          >
            {t("commerce.openRegister")}
          </Button>
        </div>
      )}
      {open.isError && <p className="text-danger-fg">{t("commerce.registerError")}</p>}
    </div>
  );
}
