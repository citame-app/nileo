import { expect, test } from "bun:test";
import { type StockTake, stockTakeDraftSchema } from "@sob/contracts";
import {
  type CountedLine,
  countLineState,
  draftChanged,
  draftCommand,
  linesFromDraft,
  summarizeCount,
} from "./stock-count";

const serum = "0198f5a0-7b1c-7000-8000-000000000100";
const mask = "0198f5a0-7b1c-7000-8000-000000000101";
const line = (counted: string, extra: Partial<CountedLine> = {}): CountedLine => ({
  productId: serum,
  name: "Repair serum",
  sku: "SERUM",
  counted,
  expected: 5,
  reserved: 2,
  ...extra,
});
const document: StockTake = {
  id: "0198f5a0-7b1c-7000-8000-000000000500",
  number: 3,
  status: "draft",
  version: 2,
  warehouseId: null,
  warehouseName: null,
  countedOn: "2026-12-10",
  includeEmpty: false,
  note: null,
  lineCount: 1,
  updatedByName: "Ana",
  createdAt: "2026-12-10T09:00:00.000Z",
  updatedAt: "2026-12-10T09:30:00.000Z",
  finishedAt: null,
  differenceUnits: null,
  productsMissingCost: null,
  generation: "reviewed",
  lines: [
    {
      productId: serum,
      name: "Repair serum",
      sku: "SERUM",
      unitLabel: "unit",
      counted: 4,
      expected: 5,
      recordedQuantity: null,
      quantityDelta: null,
    },
  ],
};

test("a counted value is compared with the units the location held when it was counted", () => {
  expect(countLineState(line(""))).toEqual({ kind: "empty" });
  expect(countLineState(line(" 5 "))).toEqual({ kind: "matches" });
  expect(countLineState(line("7"))).toEqual({ kind: "difference", quantity: 7, delta: 2 });
  expect(countLineState(line("3"))).toEqual({ kind: "difference", quantity: 3, delta: -2 });
  expect(countLineState(line("2,5"))).toEqual({ kind: "invalid" });
  expect(countLineState(line("-1"))).toEqual({ kind: "invalid" });
  expect(countLineState(line("1"))).toEqual({ kind: "belowReserved", reserved: 2 });
});

test("the summary counts touched lines, differences and lines to fix", () => {
  expect(summarizeCount([line(""), line("5"), line("8"), line("1"), line("x")])).toEqual({
    counted: 4,
    differences: 1,
    invalid: 2,
  });
});

test("a saved draft opens with its counts and saves every counted line, even the matching ones", () => {
  const lines = linesFromDraft(document);
  expect(lines.get(serum)).toMatchObject({ counted: "4", expected: 5, reserved: 0 });
  expect(draftChanged(document, lines)).toBe(false);
  lines.set(mask, line("2", { productId: mask, name: "Mask", expected: 2, reserved: 0 }));
  expect(draftChanged(document, lines)).toBe(true);
  const command = draftCommand(document, lines.values());
  expect(command?.lines).toEqual([
    { productId: serum, counted: 4, expected: 5 },
    { productId: mask, counted: 2, expected: 2 },
  ]);
  expect(command).toMatchObject({ warehouseId: "main", version: 2, generation: "reviewed" });
  expect(stockTakeDraftSchema.safeParse(command).success).toBe(true);
  lines.set(mask, line("x", { productId: mask }));
  expect(draftCommand(document, lines.values())).toBeNull();
});
