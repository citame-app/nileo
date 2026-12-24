import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { THEMES } from "@sob/contracts";
import { cssName, skinOf, themesCss } from "~/lib/skin";

const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");

describe("theme stylesheet", () => {
  test("themes.css is up to date (run `bun run themes`)", () => {
    expect(read("themes.css")).toBe(themesCss());
  });

  test("the default theme is the one written in tokens.css", () => {
    const tokens = read("tokens.css");
    const [citame] = THEMES;
    const blocks = { light: ":root {", dark: ':root[data-theme="dark"] {' } as const;
    for (const mode of ["light", "dark"] as const) {
      const start = tokens.indexOf(blocks[mode]);
      const block = tokens.slice(start, tokens.indexOf("}", start));
      for (const [role, value] of Object.entries(citame?.[mode] ?? {}))
        expect(block, `${mode} ${role}`).toContain(`--${cssName(role)}: ${value};`);
    }
  });

  test("every corner follows the theme's radius", () => {
    const fixed = readdirSync(import.meta.dir)
      .filter((file) => file.endsWith(".css") && file !== "themes.css")
      .flatMap((file) =>
        [...read(file).matchAll(/border(?:-[a-z]+)*-radius:\s*([^;]+);/g)]
          .map((match) => `${file}: ${match[1]}`)
          .filter((line) => !/: (0|50%|999px|.*var\(--radius.*)$/.test(line)),
      );
    expect(fixed).toEqual([]);
  });

  test("a single-palette theme decides light or dark; the default follows the visitor", () => {
    expect(skinOf(undefined, "dark")).toMatchObject({ skin: undefined, mode: "dark" });
    expect(skinOf("citame", undefined)).toMatchObject({ skin: undefined, mode: undefined });
    expect(skinOf("medianoche", "light")).toMatchObject({ skin: "medianoche", mode: "dark" });
    expect(skinOf("salvia", "dark")).toMatchObject({ skin: "salvia", mode: "light" });
    expect(skinOf("gone", "dark")).toMatchObject({ skin: undefined, mode: "dark" });
  });
});
