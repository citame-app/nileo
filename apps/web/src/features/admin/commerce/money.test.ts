import { expect, test } from "bun:test";
import { centsInput, inputCents, prefillUnitCost } from "./money";

test("amounts typed or pasted at reception become cents", () => {
  expect(inputCents("45")).toBe(4500);
  expect(inputCents("45,5")).toBe(4550);
  expect(inputCents("45.50")).toBe(4550);
  expect(inputCents(" 45 € ")).toBe(4500);
  expect(inputCents("45€")).toBe(4500);
  expect(inputCents("€45,50")).toBe(4550);
  expect(inputCents("12,90 EUR")).toBe(1290);
  expect(inputCents("1.234,50")).toBe(123450);
  expect(inputCents("1.234.567,00")).toBe(123456700);
});

test("ambiguous or malformed amounts are rejected", () => {
  for (const value of ["", "1.234", "12,345", "-5", "4,5,0", "abc", "45 USD", "1.23,45"])
    expect(inputCents(value)).toBeNull();
});

test("prefilled amounts use the decimal separator of the language", () => {
  expect(centsInput(4550, "en")).toBe("45.50");
  expect(centsInput(4550, "es-ES")).toBe("45,50");
  expect(inputCents(centsInput(123456, "es-ES"))).toBe(123456);
});

test("a delivery line starts from the order's agreed cost, then the last purchase price", () => {
  const product = { costing: { lastCostCents: 950 } };
  expect(prefillUnitCost(825, product, "es-ES")).toBe("8,25");
  expect(prefillUnitCost(null, product, "en")).toBe("9.50");
  expect(prefillUnitCost(undefined, { costing: { lastCostCents: null } }, "en")).toBe("");
  expect(prefillUnitCost(undefined, {}, "en")).toBe("");
});
