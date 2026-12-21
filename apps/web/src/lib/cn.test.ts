import { describe, expect, test } from "bun:test";
import { cn } from "./cn";

describe("cn", () => {
  test("skips falsy values", () => {
    expect(cn("a", false, null, undefined, "b")).toBe("a b");
  });

  test("a later utility replaces an earlier one of the same kind", () => {
    expect(cn("px-5 bg-surface", "px-2 bg-sunken")).toBe("px-2 bg-sunken");
  });

  test("keeps the type scale apart from text colours", () => {
    expect(cn("text-heading text-muted")).toBe("text-heading text-muted");
    expect(cn("text-title", "text-heading")).toBe("text-heading");
    expect(cn("text-accent-fg", "text-fg")).toBe("text-fg");
  });

  test("keeps Nileo's own classes", () => {
    expect(cn("btn btn--primary", "min-h-11")).toBe("btn btn--primary min-h-11");
  });
});
