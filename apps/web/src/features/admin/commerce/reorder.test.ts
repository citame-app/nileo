import { expect, test } from "bun:test";
import { reorderQuantity } from "./reorder";

test("suggested orders fill up to the target, or just above the minimum", () => {
  expect(reorderQuantity({ available: 1, lowStockThreshold: 2, targetStock: 10 })).toBe(9);
  expect(reorderQuantity({ available: 1, lowStockThreshold: 2, targetStock: null })).toBe(2);
  expect(reorderQuantity({ available: 0, lowStockThreshold: 0 })).toBe(1);
  expect(reorderQuantity({ available: 2, lowStockThreshold: 3, targetStock: 1 })).toBe(1);
});
