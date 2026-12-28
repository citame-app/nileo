/**
 * The theme catalogue shared by the web, the phone and the desktop.
 *
 * A theme is one JSON file in `../themes`: an id, a name, and for light and/or dark mode just
 * `bg`, `fg` and `accent`; fonts, corners and every other colour are optional (see
 * `../themes/GUIDE.md`). `bun run themes` (in `apps/web`) checks every file, fills in what it
 * leaves out and writes `themes.catalogue.json`, which all three apps read, plus the web CSS.
 */
import { z } from "zod";
import { derivePalette, paletteSourceSchema } from "./theme-derive";
import catalogue from "./themes.catalogue.json" with { type: "json" };

export const THEME_FONTS = [
  "nunito-sans",
  "lora",
  "inter",
  "dm-sans",
  "playfair-display",
  "sora",
] as const;
export type ThemeFont = (typeof THEME_FONTS)[number];

const color = z.string().regex(/^#[0-9a-f]{6}$/);
export const themePaletteSchema = z.strictObject({
  bg: color,
  surface: color,
  surfaceSunken: color,
  border: color,
  borderStrong: color,
  fg: color,
  fgMuted: color,
  accent: color,
  accentHover: color,
  accentFg: color,
  accentText: color,
  accentSoft: color,
  accentSoftFg: color,
  ring: color,
  dangerSoft: color,
  dangerFg: color,
  successSoft: color,
  successFg: color,
  warningSoft: color,
  warningFg: color,
  /** The dashboard's side rail, which may be darker than the page. */
  rail: color,
  railFg: color,
  railMuted: color,
  railActive: color,
});
export type ThemePalette = z.infer<typeof themePaletteSchema>;

const radius = z.number().int().min(0).max(32);

/**
 * How a theme feels beyond colour, type and corners. Each app draws what its platform can:
 * - `pill`: buttons, fields, tabs and chips are fully round;
 * - `glass`: bars, menus and dialogs are translucent over a blur of what is behind them;
 * - `motion`: presses spring and new content rises in (never when reduced motion is asked for);
 * - `glow`: up to three colours washed softly behind the page.
 */
const effectsShape = {
  pill: z.boolean(),
  glass: z.boolean(),
  motion: z.boolean(),
  glow: z.array(color).max(3),
};
export const themeEffectsSchema = z.strictObject(effectsShape);
export type ThemeEffects = z.infer<typeof themeEffectsSchema>;
export const themeSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
    name: z.strictObject({ es: z.string().min(1), en: z.string().min(1) }),
    fonts: z.strictObject({
      display: z.enum(THEME_FONTS),
      text: z.enum(THEME_FONTS),
      /** Pixels at the browser's default text size. */
      baseSize: z.number().int().min(14).max(18),
      displayWeight: z.number().int().min(400).max(700),
    }),
    radius: z.strictObject({ sm: radius, md: radius, lg: radius, xl: radius }),
    effects: themeEffectsSchema,
    light: themePaletteSchema.optional(),
    dark: themePaletteSchema.optional(),
  })
  .refine((theme) => theme.light || theme.dark, "A theme needs a light or a dark palette");
export type ThemeDefinition = z.infer<typeof themeSchema>;

export const DEFAULT_THEME_ID = "citame";

const DEFAULT_FONTS = {
  display: "lora",
  text: "nunito-sans",
  baseSize: 16,
  displayWeight: 400,
} as const satisfies ThemeDefinition["fonts"];
const DEFAULT_RADIUS = { sm: 4, md: 6, lg: 8, xl: 12 } as const;
const DEFAULT_EFFECTS: ThemeEffects = { pill: false, glass: false, motion: false, glow: [] };

/** What a theme file holds: only the id, the name and three colours per mode are required. */
export const themeSourceSchema = z
  .strictObject({
    $schema: z.string().optional(),
    id: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
    name: z.strictObject({ es: z.string().min(1), en: z.string().min(1) }),
    fonts: z
      .strictObject({
        display: z.enum(THEME_FONTS).optional(),
        text: z.enum(THEME_FONTS).optional(),
        baseSize: z.number().int().min(14).max(18).optional(),
        displayWeight: z.number().int().min(400).max(700).optional(),
      })
      .optional(),
    radius: z
      .strictObject({
        sm: radius.optional(),
        md: radius.optional(),
        lg: radius.optional(),
        xl: radius.optional(),
      })
      .optional(),
    effects: z
      .strictObject({
        pill: effectsShape.pill.optional(),
        glass: effectsShape.glass.optional(),
        motion: effectsShape.motion.optional(),
        glow: effectsShape.glow.optional(),
      })
      .optional(),
    light: paletteSourceSchema.optional(),
    dark: paletteSourceSchema.optional(),
  })
  .refine((theme) => theme.light || theme.dark, "A theme needs a light or a dark palette");
export type ThemeSource = z.infer<typeof themeSourceSchema>;

/** A theme file with everything it leaves out filled in. */
export function completeTheme(input: unknown): ThemeDefinition {
  const source = themeSourceSchema.parse(input);
  return themeSchema.parse({
    id: source.id,
    name: source.name,
    fonts: { ...DEFAULT_FONTS, ...source.fonts },
    radius: { ...DEFAULT_RADIUS, ...source.radius },
    effects: { ...DEFAULT_EFFECTS, ...source.effects },
    ...(source.light ? { light: derivePalette(source.light) } : {}),
    ...(source.dark ? { dark: derivePalette(source.dark) } : {}),
  });
}

/** The default first, then the themes with a light mode, then dark-only ones; each by name. */
export function orderThemes(themes: ThemeDefinition[]): ThemeDefinition[] {
  const rank = (theme: ThemeDefinition) =>
    theme.id === DEFAULT_THEME_ID ? 0 : theme.light ? 1 : 2;
  return [...themes].sort((a, b) => rank(a) - rank(b) || a.name.es.localeCompare(b.name.es, "es"));
}

export const THEMES: readonly ThemeDefinition[] = catalogue.map((theme) =>
  themeSchema.parse(theme),
);

export const findTheme = (id: string | null | undefined): ThemeDefinition | undefined =>
  THEMES.find((theme) => theme.id === id);

/** What a signed-in person has chosen. */
export const appearanceSchema = z.strictObject({
  themeId: z.string().refine((id) => findTheme(id) !== undefined, "Unknown theme"),
});
export type Appearance = z.infer<typeof appearanceSchema>;
