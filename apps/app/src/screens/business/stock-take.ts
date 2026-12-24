/**
 * The arithmetic of a stock count on the phone: what a counted value means against the units the
 * location held when it was counted, and the draft to save. Kept apart from the screen to test it.
 */
import type { StockTake, StockTakeDraft } from "@sob/contracts";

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

export type LineState =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "belowReserved"; reserved: number }
  | { kind: "matches" }
  | { kind: "difference"; delta: number };

const UNITS = /^\d{1,9}$/;

export function lineState(line: Pick<CountedLine, "counted" | "expected" | "reserved">): LineState {
  const value = line.counted.trim();
  if (value === "") return { kind: "empty" };
  if (!UNITS.test(value)) return { kind: "invalid" };
  const quantity = Number(value);
  if (quantity < line.reserved) return { kind: "belowReserved", reserved: line.reserved };
  const delta = quantity - line.expected;
  return delta === 0 ? { kind: "matches" } : { kind: "difference", delta };
}

export function countSummary(lines: Iterable<CountedLine>) {
  const summary = { counted: 0, differences: 0, invalid: 0 };
  for (const line of lines) {
    const state = lineState(line);
    if (state.kind === "empty") continue;
    summary.counted += 1;
    if (state.kind === "difference") summary.differences += 1;
    if (state.kind === "invalid" || state.kind === "belowReserved") summary.invalid += 1;
  }
  return summary;
}

/** The lines a saved draft holds, ready to edit. */
export function draftLines(document: StockTake): Map<string, CountedLine> {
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

/** The next version of the draft with every counted line, or null while a line needs fixing. */
export function nextDraft(
  document: StockTake,
  lines: Iterable<CountedLine>,
): StockTakeDraft | null {
  const saved: StockTakeDraft["lines"] = [];
  for (const line of lines) {
    const state = lineState(line);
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
  return document.lines.some(
    (saved) => lines.get(saved.productId)?.counted.trim() !== String(saved.counted),
  );
}
