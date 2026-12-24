import {
  type BankReconciliation,
  bankPaymentReconciliationResponseSchema,
  type CheckoutAttribution,
  type CheckoutListQuery,
  type CheckoutPrices,
  type CreateCheckoutInput,
  type CreateCounterPaymentMethod,
  type CreatePaymentHook,
  cancellationFeeListSchema,
  cancellationFeeSchema,
  cashDrawersSchema,
  cashSessionSchema,
  checkoutCatalogPriceSchema,
  checkoutListSchema,
  checkoutRefundSchema,
  checkoutSchema,
  counterPaymentMethodListSchema,
  counterPaymentMethodSchema,
  currentTerminalChargeSchema,
  hookTestResultSchema,
  hostedPaymentFormSchema,
  type ImportedPriceReview,
  type ImportedSettlement,
  type ImportedUnpaidReview,
  importedPartialPaymentResponseSchema,
  importedSettlementResponseSchema,
  importedUnpaidReviewResponseSchema,
  paymentCapabilitiesSchema,
  payoutTransactionsSchema,
  paymentHookListSchema,
  paymentHookSchema,
  providerPayoutsSchema,
  receiptEmailRecipientSchema,
  receiptEmailResultSchema,
  type ReviseCheckout,
  type StartPaymentInput,
  type StartTerminalCharge,
  type StartVisitTerminalCharge,
  settlementReconciliationSchema,
  startedPaymentSchema,
  terminalChargeSchema,
  terminalConnectionSchema,
  type UpdateCounterPaymentMethod,
  type UpdatePaymentHook,
  type UpdateTerminalConnection,
  unpaidAppointmentsSchema,
  type VisitPaymentInput,
  visitCheckoutSchema,
  visitPaymentSchema,
} from "@sob/contracts";
import { z } from "zod";
import type { ApiClient } from "./client";
export type CommerceMode = "admin" | "client";
const base = (mode: CommerceMode) => (mode === "admin" ? "/admin/commerce" : "/me");
export function commerceEndpoints(client: ApiClient) {
  return {
    catalogPrice: (kind: "service" | "product", id: string) =>
      client.get("/admin/commerce/catalog-price", checkoutCatalogPriceSchema, {
        query: { kind, id },
      }),
    unpaid: (query: { from: string; to: string }, signal?: AbortSignal) =>
      client.get("/admin/commerce/unpaid", unpaidAppointmentsSchema, {
        query: { ...query, booksyPaymentReview: "1", booksyBalanceReview: "1" },
        signal,
      }),
    reviewImportedPrice: (id: string, input: ImportedPriceReview) =>
      client.put(
        `/admin/commerce/appointments/${id}/imported-price`,
        input,
        z.object({ ok: z.literal(true) }),
      ),
    confirmImportedSettlement: (id: string, input: ImportedSettlement) =>
      client.put(
        `/admin/commerce/appointments/${id}/imported-settlement`,
        input,
        importedSettlementResponseSchema,
      ),
    confirmImportedPartialPayment: (id: string, input: ImportedSettlement) =>
      client.put(
        `/admin/commerce/appointments/${id}/imported-partial-payment`,
        input,
        importedPartialPaymentResponseSchema,
      ),
    confirmImportedUnpaid: (id: string, input: ImportedUnpaidReview) =>
      client.put(
        `/admin/commerce/appointments/${id}/imported-unpaid`,
        input,
        importedUnpaidReviewResponseSchema,
      ),
    capabilities: (mode: CommerceMode) =>
      client.get(
        mode === "admin" ? "/admin/commerce/capabilities" : "/me/commerce/capabilities",
        paymentCapabilitiesSchema,
      ),
    list: (query: Partial<CheckoutListQuery> = {}, signal?: AbortSignal) =>
      client.get("/admin/commerce/checkouts", checkoutListSchema, { query, signal }),
    create: (input: CreateCheckoutInput, mode: CommerceMode = "admin") =>
      client.post(`${base(mode)}/checkouts`, input, checkoutSchema),
    prepareVisit: (appointmentId: string) =>
      client.post(`/admin/commerce/visits/${appointmentId}/checkouts`, {}, visitCheckoutSchema),
    payVisit: (appointmentId: string, input: VisitPaymentInput) =>
      client.post(`/admin/commerce/visits/${appointmentId}/payments`, input, visitPaymentSchema),
    finalizePrices: (id: string, input: CheckoutPrices) =>
      client.put(`/admin/commerce/checkouts/${id}/prices`, input, checkoutSchema),
    get: (id: string, mode: CommerceMode, signal?: AbortSignal) =>
      client.get(`${base(mode)}/checkouts/${id}`, checkoutSchema, { signal }),
    byOrder: (order: string) =>
      client.get(`/me/payments/by-order/${encodeURIComponent(order)}`, checkoutSchema),
    void: (id: string, mode: CommerceMode) =>
      client.post(`${base(mode)}/checkouts/${id}/void`, {}, checkoutSchema),
    pay: (id: string, input: StartPaymentInput, mode: CommerceMode) =>
      client.post(`${base(mode)}/checkouts/${id}/payments`, input, startedPaymentSchema),
    continueBankPayment: (checkoutId: string, paymentId: string, mode: CommerceMode) =>
      client.post(
        `${base(mode)}/checkouts/${checkoutId}/payments/${paymentId}/continue`,
        {},
        hostedPaymentFormSchema,
      ),
    cash: () =>
      client.get(
        "/admin/commerce/cash-sessions/current",
        z.object({ session: cashSessionSchema.nullable() }),
      ),
    openCash: (
      openingCents: number,
      sessionId: string,
      drawer: { name?: string; staffId?: string } = {},
    ) =>
      client.post(
        "/admin/commerce/cash-sessions",
        { openingCents, sessionId, ...drawer },
        cashSessionSchema,
      ),
    cashDrawers: () =>
      client.get("/admin/commerce/cash-sessions/drawers", cashDrawersSchema, {
        cache: "no-store",
      }),
    reopenCash: (id: string, reason: string) =>
      client.post(`/admin/commerce/cash-sessions/${id}/reopen`, { reason }, cashSessionSchema),
    payouts: (after?: string) =>
      client.get("/admin/commerce/payouts", providerPayoutsSchema, {
        query: { after },
        cache: "no-store",
      }),
    payoutTransactions: (id: string) =>
      client.get(`/admin/commerce/payouts/${id}/transactions`, payoutTransactionsSchema, {
        cache: "no-store",
      }),
    reconcileSettlement: (csv: string) =>
      client.post(
        "/admin/commerce/payouts/reconciliation",
        { csv },
        settlementReconciliationSchema,
      ),
    closeCash: (
      id: string,
      countedCents: number,
      reviewedExpectedCents: number,
      reopenCount: number,
    ) =>
      client.post(
        `/admin/commerce/cash-sessions/${id}/close`,
        { countedCents, reviewedExpectedCents, reopenCount: reopenCount || undefined },
        cashSessionSchema,
      ),
    adjustCash: (input: {
      sessionId: string;
      kind: "deposit" | "withdrawal";
      amountCents: number;
      reason: string;
      idempotencyKey: string;
    }) => client.post("/admin/commerce/cash-sessions/adjust", input, cashSessionSchema),
    reconcilePayment: (id: string, input: BankReconciliation) =>
      client.post(
        `/admin/commerce/payments/${id}/reconcile`,
        input,
        bankPaymentReconciliationResponseSchema,
      ),
    refund: (
      paymentId: string,
      input: { amountCents: number; reason: string; idempotencyKey: string },
    ) => client.post(`/admin/commerce/payments/${paymentId}/refunds`, input, checkoutRefundSchema),
    executeRefund: (id: string) =>
      client.post(`/admin/commerce/refunds/${id}/execute`, {}, checkoutRefundSchema),
    cancelRefund: (id: string) =>
      client.post(`/admin/commerce/refunds/${id}/cancel`, {}, checkoutRefundSchema),
    reconcileRefund: (id: string, input: { outcome: "succeeded" | "failed"; reference: string }) =>
      client.post(`/admin/commerce/refunds/${id}/reconcile`, input, checkoutRefundSchema),
    counterMethods: () =>
      client.get("/admin/commerce/counter-methods", counterPaymentMethodListSchema),
    createCounterMethod: (input: CreateCounterPaymentMethod) =>
      client.post("/admin/commerce/counter-methods", input, counterPaymentMethodSchema),
    updateCounterMethod: (id: string, input: UpdateCounterPaymentMethod) =>
      client.patch(`/admin/commerce/counter-methods/${id}`, input, counterPaymentMethodSchema),
    revise: (id: string, input: ReviseCheckout) =>
      client.post(`/admin/commerce/checkouts/${id}/revise`, input, checkoutSchema),
    terminal: (methodId: string) =>
      client.get(`/admin/commerce/counter-methods/${methodId}/terminal`, terminalConnectionSchema, {
        cache: "no-store",
      }),
    connectTerminal: (methodId: string, input: UpdateTerminalConnection) =>
      client.put(
        `/admin/commerce/counter-methods/${methodId}/terminal`,
        input,
        terminalConnectionSchema,
      ),
    disconnectTerminal: (methodId: string) =>
      client.delete(
        `/admin/commerce/counter-methods/${methodId}/terminal`,
        terminalConnectionSchema,
      ),
    testTerminal: (methodId: string) =>
      client.post(
        `/admin/commerce/counter-methods/${methodId}/terminal/test`,
        {},
        hookTestResultSchema,
      ),
    /** Sends the amount to the method's terminal; the answer arrives in `terminalCharge`. */
    chargeTerminal: (checkoutId: string, input: StartTerminalCharge) =>
      client.post(
        `/admin/commerce/checkouts/${checkoutId}/terminal-charges`,
        input,
        terminalChargeSchema,
      ),
    /** One charge for every receipt of a visit; follow it with `terminalCharge`. */
    chargeVisitTerminal: (appointmentId: string, input: StartVisitTerminalCharge) =>
      client.post(
        `/admin/commerce/visits/${appointmentId}/terminal-charges`,
        input,
        terminalChargeSchema,
      ),
    /** The attempt in course or the last one, when it still matters. */
    terminalCharge: (checkoutId: string, signal?: AbortSignal) =>
      client.get(
        `/admin/commerce/checkouts/${checkoutId}/terminal-charges/current`,
        currentTerminalChargeSchema,
        { signal, cache: "no-store" },
      ),
    cancelTerminalCharge: (id: string) =>
      client.post(`/admin/commerce/terminal-charges/${id}/cancel`, {}, terminalChargeSchema),
    /** A collected amount the receipt could not take: record it now, or mark it reviewed. */
    settleTerminalCharge: (id: string, action: "record" | "resolve") =>
      client.post(`/admin/commerce/terminal-charges/${id}/${action}`, {}, terminalChargeSchema),
    paymentHooks: () =>
      client.get("/admin/commerce/payment-hooks", paymentHookListSchema, { cache: "no-store" }),
    createPaymentHook: (input: CreatePaymentHook) =>
      client.post("/admin/commerce/payment-hooks", input, paymentHookSchema),
    updatePaymentHook: (id: string, input: UpdatePaymentHook) =>
      client.patch(`/admin/commerce/payment-hooks/${id}`, input, paymentHookSchema),
    deletePaymentHook: (id: string) =>
      client.delete(`/admin/commerce/payment-hooks/${id}`, z.object({ ok: z.literal(true) })),
    testPaymentHook: (id: string) =>
      client.post(`/admin/commerce/payment-hooks/${id}/test`, {}, hookTestResultSchema),
    retryPaymentHook: (id: string, deliveryId: string) =>
      client.post(
        `/admin/commerce/payment-hooks/${id}/deliveries/${deliveryId}/retry`,
        {},
        paymentHookSchema,
      ),
    reassignLines: (id: string, input: CheckoutAttribution) =>
      client.put(`/admin/commerce/checkouts/${id}/attribution`, input, checkoutSchema),
    receiptRecipient: (id: string) =>
      client.get(`/admin/commerce/checkouts/${id}/email`, receiptEmailRecipientSchema),
    emailReceipt: (id: string, email?: string) =>
      client.post(
        `/admin/commerce/checkouts/${id}/email`,
        email ? { email } : {},
        receiptEmailResultSchema,
      ),
    cancellationFees: (
      query: { status?: "pending" | "all"; appointmentId?: string; clientId?: string } = {},
      signal?: AbortSignal,
    ) =>
      client.get("/admin/commerce/cancellation-fees", cancellationFeeListSchema, {
        query,
        signal,
      }),
    chargeCancellationFee: (id: string, idempotencyKey: string) =>
      client.post(
        `/admin/commerce/cancellation-fees/${id}/checkout`,
        { idempotencyKey },
        checkoutSchema,
      ),
    waiveCancellationFee: (id: string, reason: string) =>
      client.post(
        `/admin/commerce/cancellation-fees/${id}/waive`,
        { reason },
        cancellationFeeSchema,
      ),
  };
}
