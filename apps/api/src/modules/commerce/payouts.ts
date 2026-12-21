import type {
  PayoutTransactions,
  ProviderPayouts,
  SettlementReconciliation,
  SettlementRow,
} from "@sob/contracts";
import { checkoutPayment, type Database } from "@sob/db";
import { and, asc, gte, inArray, isNotNull, lt, notInArray, or } from "drizzle-orm";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { PaymentGateway } from "../../payments/types";
import { parseSettlementCsv, SettlementFileError } from "./settlement-csv";

/**
 * Provider payouts (ADR 0032). The capability is optional on the gateway: Stripe exposes its
 * payouts and the movements they settle; Redsys and Addon settle through the acquiring bank,
 * so the salon imports the settlement file and Citame matches it with its payments.
 */
export async function providerPayouts(
  gateway: PaymentGateway | null,
  principal: Principal,
  after?: string,
): Promise<ProviderPayouts> {
  requirePermission(principal, "financialReports");
  if (!gateway)
    return {
      provider: null,
      mode: "none",
      environment: null,
      balance: null,
      payouts: [],
      nextCursor: null,
    };
  const reader = gateway.payoutReader;
  if (!reader)
    return {
      provider: gateway.provider,
      mode: "manual",
      environment: gateway.environment,
      balance: null,
      payouts: [],
      nextCursor: null,
    };
  try {
    const [balance, page] = await Promise.all([
      after ? Promise.resolve(null) : reader.balance(),
      reader.payouts({ limit: 20, ...(after ? { after } : {}) }),
    ]);
    return {
      provider: gateway.provider,
      mode: "provider",
      environment: gateway.environment,
      balance,
      payouts: page.payouts.map((payout) => ({
        ...payout,
        createdAt: payout.createdAt.toISOString(),
      })),
      nextCursor: page.hasMore ? (page.payouts.at(-1)?.id ?? null) : null,
    };
  } catch {
    throw new DomainError("payment_unavailable", "The payment provider did not answer");
  }
}

/** The movements one payout settles, each matched to its Citame payment when possible. */
export async function payoutTransactions(
  db: Database,
  gateway: PaymentGateway | null,
  payoutId: string,
  principal: Principal,
): Promise<PayoutTransactions> {
  requirePermission(principal, "financialReports");
  const reader = gateway?.payoutReader;
  if (!reader) throw new DomainError("not_found", "This payment provider has no payouts to list");
  let movements: Awaited<ReturnType<typeof reader.payoutTransactions>>;
  try {
    movements = await reader.payoutTransactions(payoutId);
  } catch {
    throw new DomainError("payment_unavailable", "The payment provider did not answer");
  }
  const references = [
    ...new Set(movements.flatMap((m) => (m.providerReference ? [m.providerReference] : []))),
  ];
  const orders = [...new Set(movements.flatMap((m) => (m.order ? [m.order] : [])))];
  const payments =
    references.length || orders.length
      ? await db
          .select({
            id: checkoutPayment.id,
            checkoutId: checkoutPayment.checkoutId,
            order: checkoutPayment.bankOrder,
            reference: checkoutPayment.providerReference,
          })
          .from(checkoutPayment)
          .where(
            or(
              references.length
                ? inArray(checkoutPayment.providerReference, references)
                : undefined,
              orders.length ? inArray(checkoutPayment.bankOrder, orders) : undefined,
            ),
          )
      : [];
  return {
    transactions: movements.map((m) => {
      const payment =
        payments.find((p) => m.providerReference && p.reference === m.providerReference) ??
        payments.find((p) => m.order && p.order === m.order);
      return {
        id: m.id,
        type: m.type,
        amountCents: m.amountCents,
        feeCents: m.feeCents,
        netCents: m.netCents,
        createdAt: m.createdAt.toISOString(),
        description: m.description,
        paymentId: payment?.id ?? null,
        checkoutId: payment?.checkoutId ?? null,
        order: payment?.order ?? m.order,
      };
    }),
  };
}

/** Classifies one file row against the payment with the same order. */
export function settlementRow(
  line: { line: number; order: string; date: string | null; amountCents: number | null },
  payment: { id: string; checkoutId: string; amountCents: number; status: string } | undefined,
): SettlementRow {
  return {
    ...line,
    status: !payment
      ? "not_found"
      : line.amountCents === null || Math.abs(line.amountCents) === payment.amountCents
        ? "matched"
        : "amount_mismatch",
    paymentId: payment?.id ?? null,
    checkoutId: payment?.checkoutId ?? null,
    paymentAmountCents: payment?.amountCents ?? null,
    paymentStatus: payment?.status ?? null,
  };
}

/**
 * Matches a settlement file with Citame's online payments by order number. Nothing is written:
 * the result tells the salon which rows match, which differ in amount and which Citame does not
 * know, plus the online payments of the same dates that the file leaves out.
 */
export async function reconcileSettlement(
  db: Database,
  csv: string,
  principal: Principal,
): Promise<SettlementReconciliation> {
  requirePermission(principal, "financialReports");
  let lines: ReturnType<typeof parseSettlementCsv>;
  try {
    lines = parseSettlementCsv(csv);
  } catch (error) {
    if (error instanceof SettlementFileError)
      throw new DomainError("validation_error", error.message);
    throw error;
  }
  if (lines.length > 5000)
    throw new DomainError("validation_error", "Import at most 5,000 operations at a time");
  const orders = [...new Set(lines.map((line) => line.order))];
  const payments = orders.length
    ? await db
        .select({
          id: checkoutPayment.id,
          checkoutId: checkoutPayment.checkoutId,
          order: checkoutPayment.bankOrder,
          amountCents: checkoutPayment.amountCents,
          status: checkoutPayment.status,
        })
        .from(checkoutPayment)
        .where(inArray(checkoutPayment.bankOrder, orders))
    : [];
  const byOrder = new Map(payments.map((payment) => [payment.order, payment]));
  const rows = lines.map((line) => settlementRow(line, byOrder.get(line.order)));
  const dates = lines.flatMap((line) => (line.date ? [line.date] : [])).sort();
  const first = dates[0];
  const last = dates.at(-1);
  const limit = 500;
  const missing =
    first && last
      ? (
          await db
            .select({
              paymentId: checkoutPayment.id,
              checkoutId: checkoutPayment.checkoutId,
              order: checkoutPayment.bankOrder,
              amountCents: checkoutPayment.amountCents,
              createdAt: checkoutPayment.createdAt,
            })
            .from(checkoutPayment)
            .where(
              and(
                isNotNull(checkoutPayment.bankOrder),
                notInArray(checkoutPayment.bankOrder, orders),
                inArray(checkoutPayment.status, ["succeeded", "reconciliation"]),
                gte(checkoutPayment.createdAt, new Date(`${first}T00:00:00Z`)),
                lt(
                  checkoutPayment.createdAt,
                  new Date(new Date(`${last}T00:00:00Z`).getTime() + 86_400_000),
                ),
              ),
            )
            .orderBy(asc(checkoutPayment.createdAt), asc(checkoutPayment.id))
            .limit(limit + 1)
        ).map((payment) => ({
          ...payment,
          order: payment.order ?? "",
          createdAt: payment.createdAt.toISOString(),
        }))
      : [];
  return {
    rows,
    matched: rows.filter((row) => row.status === "matched").length,
    mismatched: rows.filter((row) => row.status === "amount_mismatch").length,
    notFound: rows.filter((row) => row.status === "not_found").length,
    totalCents: lines.reduce((sum, line) => sum + (line.amountCents ?? 0), 0),
    missing: missing.slice(0, limit),
    missingTruncated: missing.length > limit,
  };
}
