import { describe, expect, test } from "bun:test";
import { adaptComponent } from "./ui-add";

describe("adaptComponent", () => {
  test("points shadcn's helper at Nileo's cn", () => {
    expect(adaptComponent('import { cn } from "cn"')).toBe('import { cn } from "~/lib/cn"');
    expect(adaptComponent('import { cn } from "@/lib/utils"')).toBe(
      'import { cn } from "~/lib/cn"',
    );
  });

  test("rewrites shadcn's accent and muted backgrounds to sunken", () => {
    expect(adaptComponent("hover:bg-muted focus:bg-accent data-open:bg-muted/50")).toBe(
      "hover:bg-sunken focus:bg-sunken data-open:bg-sunken/50",
    );
  });

  test("leaves the roles Nileo resolves itself", () => {
    const kept = "text-muted-foreground text-accent-foreground bg-accent-soft text-muted";
    expect(adaptComponent(kept)).toBe(kept);
  });
});
