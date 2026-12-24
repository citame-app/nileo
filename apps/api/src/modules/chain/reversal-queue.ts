import { chainPayment } from "@sob/db";
import { and, eq, isNotNull } from "drizzle-orm";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";

/** Called inside the refund transaction: a chain payment goes back whole, or not at all. */
export async function queueChainReversal(
  tx: Tx,
  payment: { id: string; method: string; amountCents: number },
  refundCents: number,
) {
  if (payment.method !== "chain") return;
  if (refundCents !== payment.amountCents)
    throw new DomainError("invalid_state", "Refund a balance of another centre in full");
  const [queued] = await tx
    .update(chainPayment)
    .set({ status: "reversing", lastAttemptAt: null, attempts: 0, lastError: null })
    .where(
      and(
        eq(chainPayment.paymentId, payment.id),
        eq(chainPayment.status, "redeemed"),
        isNotNull(chainPayment.centreId),
      ),
    )
    .returning({ id: chainPayment.id });
  if (!queued)
    throw new DomainError("invalid_state", "This payment cannot be returned to its issuing centre");
}
