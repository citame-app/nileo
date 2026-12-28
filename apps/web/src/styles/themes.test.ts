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

  test("dual palettes support explicit and system dark mode", () => {
    const css = themesCss();
    for (const theme of THEMES.slice(1)) {
      if (!theme.light || !theme.dark) continue;
      for (const suffix of ['[data-theme="dark"]', ":not([data-theme])"]) {
        const selector = `:root[data-skin="${theme.id}"]${suffix} {`;
        const block = css.split(selector)[1]?.split("}")[0];
        expect(block).toContain(`--bg: ${theme.dark.bg};`);
        expect(block).toContain("color-scheme: dark;");
      }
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

  test("a theme's effects become rules scoped to its skin; others get none", () => {
    const css = themesCss();
    const aurora = THEMES.find((theme) => theme.id === "aurora");
    expect(aurora?.effects).toMatchObject({ pill: true, glass: true, motion: true });
    const scoped = (rule: string) => css.includes(`:root[data-skin="aurora"] ${rule}`);
    // Every effect rule starts with `:is(`, so a skin's own variables block never matches.
    expect(scoped(':is(.btn, [data-slot="input"]')).toBe(true);
    expect(css).toContain("backdrop-filter: blur(");
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: no-preference\) \{\n {2}:root\[data-skin="aurora"\]/,
    );
    expect(css).toContain("data:image/svg+xml,");
    for (const color of aurora?.effects.glow ?? [])
      expect(css).toContain(encodeURIComponent(color));
    const plain = THEMES.filter((theme) => theme.id !== "aurora" && theme.id !== "citame");
    for (const theme of plain) {
      const lines = css.split("\n").filter((line) => line.includes(`[data-skin="${theme.id}"] :`));
      expect(lines, theme.id).toEqual([]);
    }
  });

  test("a single-palette theme decides light or dark; the default follows the visitor", () => {
    expect(skinOf(undefined, "dark")).toMatchObject({ skin: undefined, mode: "dark" });
    expect(skinOf("citame", undefined)).toMatchObject({ skin: undefined, mode: undefined });
    expect(skinOf("medianoche", "light")).toMatchObject({ skin: "medianoche", mode: "dark" });
    expect(skinOf("salvia", "dark")).toMatchObject({ skin: "salvia", mode: "light" });
    expect(skinOf("gone", "dark")).toMatchObject({ skin: undefined, mode: "dark" });
  });
});
