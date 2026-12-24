import { clientProfile, staffProfile, type stockMovement } from "@sob/db";

/** Columns naming the client and staff member of a salon use; join both profiles to read them. */
export const movementPeople = {
  clientName: clientProfile.name,
  staffName: staffProfile.displayName,
};

export function movementView(
  row: typeof stockMovement.$inferSelect,
  readCosts: boolean,
  people: { clientName?: string | null; staffName?: string | null; readClients?: boolean } = {},
) {
  return {
    id: row.id,
    productId: row.productId,
    kind: row.kind,
    quantityDelta: row.quantityDelta,
    reason: row.reason,
    ...(row.reasonCode ? { reasonCode: row.reasonCode } : {}),
    ...(row.clientId && people.readClients
      ? { clientId: row.clientId, ...(people.clientName ? { clientName: people.clientName } : {}) }
      : {}),
    ...(row.staffId
      ? { staffId: row.staffId, ...(people.staffName ? { staffName: people.staffName } : {}) }
      : {}),
    checkoutLineId: row.checkoutLineId,
    ...(row.receiptId ? { receiptId: row.receiptId } : {}),
    ...(row.warehouseId
      ? { warehouseId: row.warehouseId, warehouseName: row.warehouseName ?? undefined }
      : {}),
    ...(row.transferId ? { transferId: row.transferId } : {}),
    createdAt: row.createdAt.toISOString(),
    ...(readCosts ? { unitCostCents: row.unitCostCents } : {}),
  };
}
