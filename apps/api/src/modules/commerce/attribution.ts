import type { CheckoutAttribution } from "@sob/contracts";
import { checkoutLine, commissionAccrual, type Database } from "@sob/db";
import { and, eq, inArray } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { accrueLines } from "../accounting/service";
import { assertActiveStaff, getCheckoutInTransaction, saleRow } from "./service";

/**
 * "Asignar venta": moves lines to another professional after checkout. Only the attribution
 * changes, so totals, taxes and any fiscal invoice stay as issued. Settled lines earn their
 * commission again for the new professional under that person's policy.
 */
export async function reassignCheckoutLines(
  db: Database,
  id: string,
  input: CheckoutAttribution,
  principal: Principal,
) {
  requirePermission(principal, "manageCommissions");
  return db.transaction(async (tx) => {
    const sale = await saleRow(tx, id, principal, true);
    if (sale.status === "void")
      throw new DomainError("invalid_state", "A void receipt cannot be reassigned");
    const lines = await tx
      .select()
      .from(checkoutLine)
      .where(eq(checkoutLine.checkoutId, id))
      .for("update");
    const byId = new Map(lines.map((line) => [line.id, line]));
    if (input.lines.some((line) => !byId.has(line.id)))
      throw new DomainError("not_found", "Line not found on this receipt");
    await assertActiveStaff(tx, [...new Set(input.lines.map((line) => line.staffId))]);
    const changes = input.lines.flatMap((change) => {
      const line = byId.get(change.id);
      const from = line?.staffId ?? sale.staffId;
      return line && from !== change.staffId
        ? [{ line, fromStaffId: from, toStaffId: change.staffId }]
        : [];
    });
    if (!changes.length) return getCheckoutInTransaction(tx, id, principal);
    const moved = [];
    for (const change of changes) {
      const [updated] = await tx
        .update(checkoutLine)
        .set({ staffId: change.toStaffId })
        .where(eq(checkoutLine.id, change.line.id))
        .returning();
      if (updated) moved.push(updated);
    }
    if (sale.fulfilledAt) {
      const ids = moved.map((line) => line.id);
      await tx
        .delete(commissionAccrual)
        .where(
          and(eq(commissionAccrual.checkoutId, id), inArray(commissionAccrual.checkoutLineId, ids)),
        );
      await accrueLines(tx, sale, moved);
    }
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.checkout_attribution_changed",
      entity: "checkout",
      entityId: id,
      metadata: {
        lines: changes.map((change) => ({
          id: change.line.id,
          fromStaffId: change.fromStaffId,
          toStaffId: change.toStaffId,
        })),
      },
    });
    return getCheckoutInTransaction(tx, id, principal);
  });
}
