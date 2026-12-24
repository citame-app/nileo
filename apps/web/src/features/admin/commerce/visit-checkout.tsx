import { ApiError } from "@sob/api-client";
import {
  type StartVisitTerminalCharge,
  type UserRole,
  type VisitCheckout as VisitCheckoutData,
  type VisitPaymentInput,
  visitPaymentInputSchema,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { Button } from "~/components/ui/button";
import { useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney, formatTime } from "~/lib/format";
import { CheckoutPanel } from "./checkout-panel";
import { invalidateCommerce } from "./invalidate";
import { counterTenders, MethodTiles, OpenDrawerPrompt, useCashDrawers } from "./method-tiles";
import { paymentMethodName } from "./payment-method";
import { TerminalChargeStatus, terminalChargeKey } from "./terminal-charge";

const savedPaymentSchema = z.object({
  request: visitPaymentInputSchema,
  totalCents: z.number().int().positive(),
});
type SavedPayment = z.infer<typeof savedPaymentSchema>;

function recoverPayment(key: string): SavedPayment | null {
  try {
    const saved = savedPaymentSchema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? "null"));
    return saved.success ? saved.data : null;
  } catch {
    return null;
  }
}

/** The section opens at the end of a long drawer, below what is on screen. */
const reveal = (section: HTMLElement | null) => section?.scrollIntoView?.({ block: "start" });

export function VisitCheckout({
  appointmentId,
  groupId,
  source,
  actorId,
  role,
}: {
  appointmentId: string;
  groupId: string;
  source: VisitCheckoutData["source"];
  actorId: string;
  role: UserRole;
}) {
  const { t, locale, timeZone } = useI18n();
  const online = useOnline();
  const queries = useQueryClient();
  const sectionId = useId();
  const key = `citame:visit-payment:${encodeURIComponent(actorId)}:${source}:${groupId}`;
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(() => recoverPayment(key));
  const [receiptId, setReceiptId] = useState<string>();
  const [selectedMethod, setMethod] = useState("");
  const [storageError, setStorageError] = useState(false);
  const inFlight = useRef(false);
  const prepare = useMutation({
    mutationFn: () => api().commerce.prepareVisit(appointmentId),
  });
  const capabilities = useQuery({
    queryKey: ["commerce", "admin", "capabilities"],
    queryFn: () => api().commerce.capabilities("admin"),
    enabled: open,
  });
  const tenders = counterTenders(t, capabilities.data);
  const drawers = useCashDrawers(open);
  const isDisabled = (option: (typeof tenders)[number]) =>
    drawers.closed && option.method === "cash";
  const tender =
    tenders.find((option) => option.value === selectedMethod && !isDisabled(option)) ??
    tenders.find((option) => !isDisabled(option)) ??
    tenders[0];
  const clear = (request: VisitPaymentInput) => {
    setPending(null);
    try {
      if (recoverPayment(key)?.request.idempotencyKey === request.idempotencyKey)
        sessionStorage.removeItem(key);
    } catch {
      /* The retry remains scoped to this tab when storage is unavailable. */
    }
  };
  const pay = useMutation({
    networkMode: "always",
    mutationFn: (request: VisitPaymentInput) => api().commerce.payVisit(appointmentId, request),
    onSuccess: (_result, request) => {
      clear(request);
      void invalidateCommerce(queries);
    },
    onError: (error, request) => {
      if (
        error instanceof ApiError &&
        error.status < 500 &&
        ![401, 403, 404, 408, 429].includes(error.status)
      ) {
        clear(request);
      }
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });
  const review = prepare.data?.paymentReview;
  const amount = pending?.totalCents ?? review?.totalCents;
  const reviewHasOpenReceipts = prepare.data?.appointments.some(
    (part) =>
      part.status !== "cancelled" && !part.settledExternally && part.receipt?.status === "open",
  );
  // One charge for the whole visit answers for any of its receipts.
  const [chargedReceipt, setChargedReceipt] = useState<string>();
  const terminalReceipt = chargedReceipt ?? review?.allocations[0]?.receiptId;
  const terminal = useQuery({
    queryKey: terminalChargeKey(terminalReceipt ?? ""),
    queryFn: ({ signal }) => api().commerce.terminalCharge(terminalReceipt ?? "", signal),
    enabled: open && terminalReceipt !== undefined && tenders.some((option) => option.terminal),
    refetchInterval: (query) => (query.state.data?.charge?.status === "waiting" ? 1500 : false),
  });
  const charge = terminal.data?.charge ?? null;
  const waiting = charge?.status === "waiting";
  const { mutate: reload } = prepare;
  const collected =
    chargedReceipt !== undefined && charge?.status === "approved" && charge.visitAppointmentId
      ? charge
      : null;
  const collectedId = collected?.id;
  useEffect(() => {
    if (!collectedId) return;
    reload();
    void invalidateCommerce(queries);
  }, [collectedId, reload, queries]);
  const sendToTerminal = useMutation({
    mutationFn: (request: StartVisitTerminalCharge) =>
      api().commerce.chargeVisitTerminal(appointmentId, request),
    onSuccess: (sent) => {
      setChargedReceipt(sent.checkoutId);
      queries.setQueryData(terminalChargeKey(sent.checkoutId), { charge: sent });
    },
  });
  const terminalKey = useRef(crypto.randomUUID());
  const send = () => {
    if (!online || !review || !tender?.counterMethodId || sendToTerminal.isPending) return;
    sendToTerminal.mutate(
      {
        counterMethodId: tender.counterMethodId,
        reviewToken: review.token,
        idempotencyKey: terminalKey.current,
      },
      {
        onSuccess: () => {
          terminalKey.current = crypto.randomUUID();
        },
      },
    );
  };
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const refresh = () => {
    setReceiptId(undefined);
    pay.reset();
    sendToTerminal.reset();
    setChargedReceipt(undefined);
    prepare.mutate();
  };
  const submit = () => {
    if (!online || inFlight.current || (!pending && (!review || pay.isError))) return;
    const draft =
      pending ??
      (review &&
        tender && {
          request: {
            method: tender.method as VisitPaymentInput["method"],
            // Without an identifier the server uses its built-in cash or card.
            ...(tender.counterMethodId ? { counterMethodId: tender.counterMethodId } : {}),
            reviewToken: review.token,
            idempotencyKey: crypto.randomUUID(),
          },
          totalCents: review.totalCents,
        });
    if (!draft) return;
    if (!pending) {
      try {
        sessionStorage.setItem(key, JSON.stringify(draft));
      } catch {
        setStorageError(true);
        return;
      }
    }
    setStorageError(false);
    setPending(draft);
    inFlight.current = true;
    pay.mutate(draft.request);
  };

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        aria-expanded={open}
        aria-controls={sectionId}
        disabled={pay.isPending || (!online && !open && !pending)}
        onClick={() => {
          setOpen(!open);
          if (!open && !pending && !pay.isSuccess) refresh();
        }}
      >
        {t(open ? "commerce.visit.hide" : "commerce.visit.review")}
      </Button>
      <section id={sectionId} hidden={!open} aria-labelledby={`${sectionId}-title`}>
        {open && (
          <div className="space-y-4 rounded-xl border border-line bg-surface p-4">
            <h3 id={`${sectionId}-title`} className="font-display text-lg font-semibold">
              {t("commerce.visit.title")}
            </h3>
            {receiptId ? (
              <>
                <Button type="button" variant="secondary" disabled={!online} onClick={refresh}>
                  {t("commerce.visit.back")}
                </Button>
                <CheckoutPanel id={receiptId} mode="admin" role={role} />
              </>
            ) : (
              <>
                {prepare.isPending && <p role="status">{t("admin.loading")}</p>}
                {prepare.isError && !pending && (
                  <p role="alert" className="text-danger-fg">
                    {t("commerce.visit.prepareError")}
                  </p>
                )}
                {prepare.data && (
                  <ul ref={reveal} className="divide-y divide-line">
                    {prepare.data.appointments.map((part) => {
                      const receipt = part.receipt;
                      const due =
                        review?.allocations.find((line) => line.receiptId === receipt?.id)
                          ?.amountCents ?? 0;
                      const payable = part.status !== "cancelled" && !part.settledExternally;
                      const bankPending = receipt?.payments.some(
                        ({ status }) => status === "pending" || status === "reconciliation",
                      );
                      const pricePending =
                        receipt?.protection?.state !== "pending" &&
                        receipt?.lines.some(({ pricePending }) => pricePending);
                      const allocated = pay.data?.allocations.find(
                        (item) => item.receiptId === receipt?.id,
                      );
                      return (
                        <li key={part.appointmentId} className="space-y-1 py-3">
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <p className="font-medium">
                              {part.staffName} · {formatTime(part.startsAt, timeZone, locale)}
                            </p>
                            <span className="text-sm tabular-nums">
                              {part.status === "cancelled"
                                ? t("calendar.status.cancelled")
                                : part.settledExternally
                                  ? t("commerce.visit.externallySettled")
                                  : allocated
                                    ? t("commerce.visit.recordedPart", {
                                        amount: money(allocated.amountCents),
                                      })
                                    : bankPending
                                      ? t("commerce.visit.bankPending")
                                      : pricePending
                                        ? t("commerce.visit.pricePending")
                                        : payable && review && receipt?.status === "open" && due > 0
                                          ? money(due)
                                          : receipt
                                            ? t(`commerce.status.${receipt.status}`)
                                            : "—"}
                            </span>
                          </div>
                          <p className="text-sm text-muted">{part.serviceNames.join(" · ")}</p>
                          {receipt && payable && !pending && !pay.isPending && (
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() => setReceiptId(receipt.id)}
                            >
                              {t("commerce.details")}
                            </Button>
                          )}
                          {receipt && !payable && (
                            <details className="text-sm">
                              <summary className="cursor-pointer py-2 font-medium">
                                {t("commerce.details")}
                              </summary>
                              <dl className="grid grid-cols-2 gap-1 text-muted">
                                <dt>{t("commerce.total")}</dt>
                                <dd>{money(receipt.totalCents)}</dd>
                                <dt>{t("commerce.paid")}</dt>
                                <dd>{money(receipt.paidCents)}</dd>
                                <dt>{t("commerce.refunded")}</dt>
                                <dd>{money(receipt.refundedCents)}</dd>
                              </dl>
                            </details>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {pay.data && (
                  <p role="status" className="font-medium text-success-fg">
                    {t("commerce.visit.recorded", { amount: money(pay.data.totalCents) })}
                  </p>
                )}
                {collected && !pay.data && (
                  <p role="status" className="font-medium text-success-fg">
                    {t("commerce.visit.recorded", { amount: money(collected.amountCents) })}
                  </p>
                )}
                {charge && !pay.data && <TerminalChargeStatus charge={charge} money={money} />}
                {pay.data && !prepare.data && (
                  <ul className="divide-y divide-line">
                    {pay.data.allocations.map((allocation) => (
                      <li
                        key={allocation.receiptId}
                        className="flex flex-wrap items-center justify-between gap-2 py-2"
                      >
                        <span>
                          {t("commerce.visit.recordedPart", {
                            amount: money(allocation.amountCents),
                          })}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => setReceiptId(allocation.receiptId)}
                        >
                          {t("commerce.details")}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {prepare.data && !review && !pending && !pay.data && !collected && (
                  <p className="text-sm text-muted">
                    {t(
                      reviewHasOpenReceipts
                        ? "commerce.visit.noPayment"
                        : "commerce.visit.noBalance",
                    )}
                  </p>
                )}
                {pay.isError && !pending && (
                  <p role="alert" className="text-danger-fg">
                    {t("commerce.visit.changed")}
                  </p>
                )}
                {!online && !pay.data && (
                  <p role="status" className="text-sm text-muted">
                    {t("commerce.visit.reconnect")}
                  </p>
                )}
                {(prepare.isError ||
                  (pay.isError && !pending) ||
                  (reviewHasOpenReceipts && !review && !pending && !pay.data)) && (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={!online || prepare.isPending}
                    onClick={refresh}
                  >
                    {t("commerce.visit.reload")}
                  </Button>
                )}
                {amount !== undefined && !pay.data && !waiting && (!pay.isError || pending) && (
                  <form
                    aria-labelledby={`${sectionId}-title`}
                    className="space-y-3 border-t border-line pt-4"
                    method="post"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!pending && tender?.terminal) send();
                      else submit();
                    }}
                  >
                    {storageError && (
                      <p role="alert" className="text-danger-fg">
                        {t("commerce.visit.storageError")}
                      </p>
                    )}
                    {pending ? (
                      <div className="space-y-1 text-sm">
                        <p className="font-medium">
                          {paymentMethodName(
                            t,
                            pending.request.method,
                            tenders.find(
                              (option) =>
                                option.counterMethodId === pending.request.counterMethodId,
                            )?.label,
                          )}
                        </p>
                        <p role="status" className="text-muted">
                          {t(
                            pay.isPending ? "commerce.visit.recording" : "commerce.visit.uncertain",
                          )}
                        </p>
                      </div>
                    ) : (
                      <MethodTiles
                        name={`${sectionId}-method`}
                        options={tenders}
                        selected={tender?.value ?? ""}
                        isDisabled={isDisabled}
                        onSelect={(value) => {
                          setMethod(value);
                          sendToTerminal.reset();
                          terminalKey.current = crypto.randomUUID();
                        }}
                      />
                    )}
                    {!pending && tender?.method === "external_card" && !tender.terminal && (
                      <p className="text-sm text-muted">{t("commerce.cardHint")}</p>
                    )}
                    {sendToTerminal.isError && (
                      <p role="alert" className="text-danger-fg">
                        {t("commerce.terminal.sendError")}
                      </p>
                    )}
                    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                      {!pending && tender?.terminal && (
                        <Button
                          variant="ghost"
                          size="lg"
                          disabled={!online || pay.isPending || sendToTerminal.isPending}
                          onClick={submit}
                        >
                          {t("commerce.terminal.manual")}
                        </Button>
                      )}
                      <Button
                        type="submit"
                        size="lg"
                        loading={sendToTerminal.isPending}
                        disabled={
                          !online || pay.isPending || (!pending && (!tender || isDisabled(tender)))
                        }
                      >
                        {t(
                          pending
                            ? "commerce.visit.retry"
                            : tender?.terminal
                              ? "commerce.terminal.send"
                              : "commerce.visit.record",
                          { amount: money(amount) },
                        )}
                      </Button>
                    </div>
                    {!pending &&
                      drawers.closed &&
                      tenders.some((option) => option.method === "cash") && (
                        <OpenDrawerPrompt canOpen={drawers.canManage} onOpened={drawers.refetch} />
                      )}
                  </form>
                )}
              </>
            )}
          </div>
        )}
      </section>
    </>
  );
}
