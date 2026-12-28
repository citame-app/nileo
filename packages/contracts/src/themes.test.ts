import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { buildCatalogue, catalogueText, SCHEMA_FILE, schemaText } from "../scripts/themes";
import { appearanceSchema, completeTheme, DEFAULT_THEME_ID, THEMES, themeSchema } from "./themes";

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** [foreground, background, minimum]: 4.5 for text, 3 for boundaries and focus rings (WCAG AA). */
const PAIRS = [
  ["fg", "bg", 4.5],
  ["fg", "surface", 4.5],
  ["fg", "surfaceSunken", 4.5],
  ["fgMuted", "bg", 4.5],
  ["fgMuted", "surface", 4.5],
  ["fgMuted", "surfaceSunken", 4.5],
  ["accentFg", "accent", 4.5],
  ["accentFg", "accentHover", 4.5],
  ["accentText", "bg", 4.5],
  ["accentText", "surface", 4.5],
  ["accentSoftFg", "accentSoft", 4.5],
  ["dangerFg", "dangerSoft", 4.5],
  ["successFg", "successSoft", 4.5],
  ["warningFg", "warningSoft", 4.5],
  ["dangerFg", "bg", 4.5],
  ["ring", "bg", 3],
  ["ring", "surface", 3],
  ["borderStrong", "bg", 3],
  ["borderStrong", "surface", 3],
  ["accent", "bg", 3],
  ["railFg", "rail", 4.5],
  ["railMuted", "rail", 4.5],
  ["railFg", "railActive", 4.5],
] as const;

describe("themes", () => {
  test("ships thirteen themes: the default first, then light ones, then dark-only ones", () => {
    expect(THEMES).toHaveLength(13);
    expect(THEMES[0]?.id).toBe(DEFAULT_THEME_ID);
    const [first, ...others] = THEMES;
    expect(first?.light && first.dark).toBeTruthy();
    const darkOnly = others.findIndex((t) => !t.light);
    expect(others.slice(darkOnly).every((t) => !t.light)).toBe(true);
    expect(others.filter((t) => t.light).length).toBeGreaterThanOrEqual(4);
    expect(others.filter((t) => !t.light).length).toBeGreaterThanOrEqual(3);
  });

  test("the catalogue and the editor schema are up to date (run `bun run themes`)", async () => {
    const folder = join(import.meta.dir, "..");
    expect(await Bun.file(join(folder, "src/themes.catalogue.json")).text()).toBe(
      catalogueText(await buildCatalogue()),
    );
    expect(await Bun.file(join(folder, "themes", SCHEMA_FILE)).text()).toBe(schemaText());
  });

  test("a file with three colours becomes a complete, readable theme", () => {
    const theme = completeTheme({
      id: "prueba",
      name: { es: "Prueba", en: "Test" },
      light: { bg: "#fdfbf7", fg: "#222222", accent: "#e8a33d" },
      dark: { bg: "#101010", fg: "#eeeeee", accent: "#3355aa" },
    });
    expect(theme.fonts.text).toBe("nunito-sans");
    expect(theme.radius.md).toBe(6);
    expect(theme.effects).toEqual({ pill: false, glass: false, motion: false, glow: [] });
    for (const palette of [theme.light, theme.dark]) {
      if (!palette) throw new Error("Missing palette");
      for (const [fg, bg, minimum] of PAIRS.filter(([, , m]) => m > 3))
        expect(contrast(palette[fg], palette[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(
          minimum,
        );
    }
    expect(
      completeTheme({
        id: "propio",
        name: { es: "Propio", en: "Own" },
        dark: { bg: "#101010", fg: "#eeeeee", accent: "#3355aa", rail: "#000000" },
      }).dark?.rail,
    ).toBe("#000000");
  });

  test("a theme can ask for round controls, glass, motion and a glow of up to three colours", () => {
    const base = { id: "brillo", name: { es: "Brillo", en: "Glow" } };
    const light = { bg: "#ffffff", fg: "#111111", accent: "#111111" };
    const theme = completeTheme({
      ...base,
      fonts: { display: "sora" },
      effects: { pill: true, glass: true, glow: ["#00d4e3", "#f2c40a"] },
      light,
    });
    expect(theme.fonts.display).toBe("sora");
    expect(theme.effects).toEqual({
      pill: true,
      glass: true,
      motion: false,
      glow: ["#00d4e3", "#f2c40a"],
    });
    const glow = ["#000000", "#111111", "#222222", "#333333"];
    expect(() => completeTheme({ ...base, effects: { glow }, light })).toThrow();
    expect(() => completeTheme({ ...base, effects: { blur: true }, light })).toThrow();
  });

  test("every theme file in the folder is registered, under its own name", () => {
    const files = readdirSync(join(import.meta.dir, "../themes"))
      .filter((file) => file.endsWith(".json") && file !== SCHEMA_FILE)
      .map((file) => file.slice(0, -5))
      .sort();
    expect(THEMES.map((t) => t.id).sort()).toEqual(files);
  });

  for (const theme of THEMES)
    for (const mode of ["light", "dark"] as const) {
      const palette = theme[mode];
      if (!palette) continue;
      test(`${theme.id} (${mode}) is readable`, () => {
        for (const [fg, bg, minimum] of PAIRS)
          expect(contrast(palette[fg], palette[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(
            minimum,
          );
      });
    }

  test("a theme needs at least one palette, and unknown keys are refused", () => {
    const [first] = THEMES;
    const { light: _l, dark: _d, ...bare } = first as (typeof THEMES)[number];
    expect(themeSchema.safeParse(bare).success).toBe(false);
    expect(themeSchema.safeParse({ ...first, colour: "red" }).success).toBe(false);
  });

  test("a saved choice must be a theme that exists", () => {
    expect(appearanceSchema.parse({ themeId: DEFAULT_THEME_ID }).themeId).toBe(DEFAULT_THEME_ID);
    expect(appearanceSchema.safeParse({ themeId: "nope" }).success).toBe(false);
  });
});
