import { expect, test } from "bun:test";
import {
  detectDelimiter,
  parseAmountCents,
  parseSettlementCsv,
  parseSettlementDate,
  SettlementFileError,
  splitCsvLine,
} from "./settlement-csv";

test("splits quoted cells and detects the delimiter", () => {
  expect(splitCsvLine('a;"b;c";"d ""e"""', ";")).toEqual(["a", "b;c", 'd "e"']);
  expect(detectDelimiter("Fecha;Pedido;Importe")).toBe(";");
  expect(detectDelimiter("date,order,amount")).toBe(",");
});

test("reads Spanish and English amounts and dates", () => {
  expect(parseAmountCents("1.234,56")).toBe(123456);
  expect(parseAmountCents("1,234.56")).toBe(123456);
  expect(parseAmountCents("25,00 €")).toBe(2500);
  expect(parseAmountCents("abc")).toBeNull();
  expect(parseSettlementDate("05/12/2026")).toBe("2026-12-05");
  expect(parseSettlementDate("2026-12-05 10:00")).toBe("2026-12-05");
});

test("finds the columns by header and keeps only order rows", () => {
  const csv = [
    "Informe de liquidación",
    "Fecha;Nº Pedido;Importe EUR;Estado",
    "05/12/2026;'1234ABCD;25,00;Autorizada",
    "06/12/2026;total;100,00;",
    "",
  ].join("\r\n");
  expect(parseSettlementCsv(csv)).toEqual([
    { line: 3, order: "1234ABCD", date: "2026-12-05", amountCents: 2500 },
  ]);
});

test("rejects a file without an order column", () => {
  expect(() => parseSettlementCsv("a;b\n1;2")).toThrow(SettlementFileError);
});
