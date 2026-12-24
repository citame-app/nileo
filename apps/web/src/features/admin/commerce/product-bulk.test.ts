import { describe, expect, test } from "bun:test";
import { bulkChange } from "./product-bulk";

describe("bulkChange", () => {
  test("builds each bulk action from the chosen value", () => {
    expect(bulkChange("resellable", "false")).toEqual({ kind: "resellable", resellable: false });
    expect(bulkChange("active", "true")).toEqual({ kind: "active", active: true });
    expect(bulkChange("tax", "1000")).toEqual({ kind: "tax", taxBasisPoints: 1000 });
    expect(bulkChange("category", "")).toEqual({ kind: "category", categoryId: null });
    expect(bulkChange("location", "  Almacén B ")).toEqual({
      kind: "location",
      storageLocation: "Almacén B",
    });
    expect(bulkChange("location", "   ")).toEqual({ kind: "location", storageLocation: null });
  });

  test("rejects incomplete or invalid values", () => {
    expect(bulkChange("tax", "")).toBeNull();
    expect(bulkChange("tax", "20000")).toBeNull();
    expect(bulkChange("category", "not-an-id")).toBeNull();
    expect(bulkChange("location", "x".repeat(81))).toBeNull();
  });
});
