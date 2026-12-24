import type { StockTake, StockTakeDraft, WarehouseStock } from "@sob/contracts";

export type CountBalance = WarehouseStock["products"][number];

/** One product counted on the shelf, with the units the location held when it was counted. */
export type CountedLine = {
  productId: string;
  name: string;
  sku: string;
  photoVersion?: string;
  counted: string;
  expected: number;
  /** Units reserved for open sales when it was counted (0 when unknown). */
  reserved: number;
};

export type CountLineState =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "belowReserved"; reserved: number }
  | { kind: "matches" }
  | { kind: "difference"; quantity: number; delta: number };

const UNITS = /^\d{1,9}$/;

/** What a counted value means against the units the location held when it was counted. */
export function countLineState(
  line: Pick<CountedLine, "counted" | "expected" | "reserved">,
): CountLineState {
  const value = line.counted.trim();
  if (value === "") return { kind: "empty" };
  if (!UNITS.test(value)) return { kind: "invalid" };
  const quantity = Number(value);
  if (quantity < line.reserved) return { kind: "belowReserved", reserved: line.reserved };
  const delta = quantity - line.expected;
  return delta === 0 ? { kind: "matches" } : { kind: "difference", quantity, delta };
}

export type CountSummary = { counted: number; differences: number; invalid: number };

export function summarizeCount(lines: Iterable<CountedLine>): CountSummary {
  const summary: CountSummary = { counted: 0, differences: 0, invalid: 0 };
  for (const line of lines) {
    const state = countLineState(line);
    if (state.kind === "empty") continue;
    summary.counted += 1;
    if (state.kind === "difference") summary.differences += 1;
    if (state.kind === "invalid" || state.kind === "belowReserved") summary.invalid += 1;
  }
  return summary;
}

/** A counted line from a warehouse balance, counted against what the location holds now. */
export function lineFromBalance(balance: CountBalance, counted: string): CountedLine {
  return {
    productId: balance.productId,
    name: balance.name,
    sku: balance.sku,
    ...(balance.photoVersion ? { photoVersion: balance.photoVersion } : {}),
    counted,
    expected: balance.onHand,
    reserved: balance.reserved,
  };
}

/** The lines a saved draft holds, ready to edit. */
export function linesFromDraft(document: StockTake): Map<string, CountedLine> {
  return new Map(
    document.lines.map((line) => [
      line.productId,
      {
        productId: line.productId,
        name: line.name,
        sku: line.sku,
        ...(line.photoVersion ? { photoVersion: line.photoVersion } : {}),
        counted: String(line.counted),
        expected: line.expected,
        reserved: 0,
      },
    ]),
  );
}

/** The draft to save: every counted line, or null while any line is invalid. */
export function draftCommand(
  document: Pick<
    StockTake,
    "warehouseId" | "countedOn" | "includeEmpty" | "note" | "version" | "generation"
  >,
  lines: Iterable<CountedLine>,
): StockTakeDraft | null {
  const saved: StockTakeDraft["lines"] = [];
  for (const line of lines) {
    const state = countLineState(line);
    if (state.kind === "empty") continue;
    if (state.kind === "invalid" || state.kind === "belowReserved") return null;
    saved.push({
      productId: line.productId,
      counted: Number(line.counted.trim()),
      expected: line.expected,
    });
  }
  return {
    warehouseId: document.warehouseId ?? "main",
    countedOn: document.countedOn,
    includeEmpty: document.includeEmpty,
    note: document.note,
    version: document.version,
    generation: document.generation,
    lines: saved,
  };
}

/** Whether the edited lines differ from the saved draft. */
export function draftChanged(document: StockTake, lines: Map<string, CountedLine>): boolean {
  const counted = [...lines.values()].filter((line) => line.counted.trim() !== "");
  if (counted.length !== document.lines.length) return true;
  return document.lines.some((saved) => {
    const line = lines.get(saved.productId);
    return !line || line.counted.trim() !== String(saved.counted);
  });
}
