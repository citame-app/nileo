import type { InternalUseInput, InternalUseResult } from "@sob/contracts";
import { type Database, retailProduct } from "@sob/db";
import { eq } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { moveStock } from "./service";

/** Per-line key derived from the request key, within the 100-character limit. */
export const internalUseLineKey = (key: string, index: number) => `${key.slice(0, 90)}-iu${index}`;

/**
 * Products used by the salon itself, recorded from the counter ("Consumo interno"). Every line is
 * a stock consumption from the main warehouse with the `internal_use` reason, the professional
 * and the optional client, all in one transaction: either every product is taken or none.
 */
export async function recordInternalUse(
  db: Database,
  input: InternalUseInput,
  principal: Principal,
  generation: string,
): Promise<InternalUseResult> {
  requirePermission(principal, "writeInventory");
  return db.transaction(async (tx) => {
    const products: InternalUseResult["products"] = [];
    for (const [index, line] of input.lines.entries()) {
      const [row] = await tx
        .select({ version: retailProduct.version, active: retailProduct.active })
        .from(retailProduct)
        .where(eq(retailProduct.id, line.productId));
      if (!row) throw new DomainError("not_found", "Product not found");
      const view = await moveStock(
        tx,
        line.productId,
        {
          kind: "consume",
          quantity: line.quantity,
          reason: input.reason,
          reasonCode: "internal_use",
          version: row.version,
          idempotencyKey: internalUseLineKey(input.idempotencyKey, index),
          generation,
          ...(input.staffId ? { staffId: input.staffId } : {}),
          ...(input.clientId ? { clientId: input.clientId } : {}),
        },
        principal,
        generation,
      );
      products.push({ id: view.id, name: view.name, available: view.available });
    }
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "inventory.internal_use",
      entity: "retail_product",
      entityId: input.lines[0]?.productId ?? null,
      metadata: {
        lines: input.lines.map((line) => ({ productId: line.productId, quantity: line.quantity })),
        staffId: input.staffId ?? null,
        clientId: input.clientId ?? null,
      },
    });
    return { products };
  });
}
