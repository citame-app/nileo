import type { Product } from "@sob/contracts";

/**
 * Units to order for a low-stock product: up to its target stock, or one above its minimum
 * when it has no target. Never less than one, so a misconfigured target still yields a line.
 */
export function reorderQuantity(
  product: Pick<Product, "available" | "lowStockThreshold" | "targetStock">,
): number {
  const goal = product.targetStock ?? product.lowStockThreshold + 1;
  return Math.max(1, goal - product.available);
}
