import type { ThemeDefinition, ThemeFont, ThemePalette } from "@sob/contracts";

export const families: Record<ThemeFont, string> = {
  "dm-sans": "DM Sans",
  inter: "Inter",
  lora: "Lora",
  "nunito-sans": "Nunito Sans",
  "playfair-display": "Playfair Display",
  sora: "Sora",
};

/**
 * A Native Shell theme file: shadcn/ui's `cssVars`, which token classes (`bg-primary`), `token()`
 * and Rust components draw with. Built from the shared Nileo themes (ADR 0031) so the app looks
 * like the dashboard and follows the theme a user picks there.
 */
export interface NshTheme {
  cssVars: {
    theme: Record<string, string>;
    light: Record<string, string>;
    dark: Record<string, string>;
  };
}

/** Nileo palette roles as shadcn tokens, plus the roles shadcn has no name for. */
function palette(colors: ThemePalette): Record<string, string> {
  return {
    background: colors.bg,
    foreground: colors.fg,
    card: colors.surface,
    "card-foreground": colors.fg,
    popover: colors.surface,
    "popover-foreground": colors.fg,
    primary: colors.accent,
    "primary-foreground": colors.accentFg,
    secondary: colors.accentSoft,
    "secondary-foreground": colors.accentSoftFg,
    muted: colors.surfaceSunken,
    "muted-foreground": colors.fgMuted,
    accent: colors.accentSoft,
    "accent-foreground": colors.accentSoftFg,
    destructive: colors.dangerFg,
    border: colors.border,
    input: colors.borderStrong,
    ring: colors.ring,
    "primary-hover": colors.accentHover,
    "accent-text": colors.accentText,
    "border-strong": colors.borderStrong,
    "danger-soft": colors.dangerSoft,
    "danger-fg": colors.dangerFg,
    "success-soft": colors.successSoft,
    "success-fg": colors.successFg,
    "warning-soft": colors.warningSoft,
    "warning-fg": colors.warningFg,
    sidebar: colors.rail,
    "sidebar-foreground": colors.railFg,
    "sidebar-accent": colors.railActive,
    "sidebar-accent-foreground": colors.railFg,
  };
}

export function toNshTheme(theme: ThemeDefinition): NshTheme {
  // A theme may define one appearance only; the other then uses the same colors.
  const light = theme.light ?? theme.dark;
  const dark = theme.dark ?? theme.light;
  if (!light || !dark) throw new TypeError(`theme ${theme.id} has no palette`);
  return {
    cssVars: {
      theme: {
        "font-sans": families[theme.fonts.text],
        "font-display": families[theme.fonts.display],
        radius: `${theme.radius.lg}px`,
        "radius-sm": `${theme.radius.sm}px`,
        "radius-md": `${theme.radius.md}px`,
        "radius-lg": `${theme.radius.lg}px`,
        "radius-xl": `${theme.radius.xl}px`,
        // Buttons and segmented choices: fully round in a `pill` theme.
        "radius-control": theme.effects.pill ? "999px" : `${theme.radius.lg}px`,
      },
      light: palette(light),
      dark: palette(dark),
    },
  };
}

/** `#rrggbb` with an alpha from 0 to 1, as `#rrggbbaa`. */
const withAlpha = (hex: string, alpha: number) =>
  `${hex}${Math.round(alpha * 255)
    .toString(16)
    .padStart(2, "0")}`;

/**
 * A theme's `glow` as a page background: one soft band per colour, side by side, sweeping up
 * across the page (the web draws the same ribbons, blurred, from an SVG).
 */
export function glowImage(glow: readonly string[], dark: boolean): string | undefined {
  if (glow.length === 0) return undefined;
  const alpha = dark ? 0.22 : 0.4;
  const stops = glow.flatMap((color, index) => {
    const start = 52 + index * 9;
    return [
      `${withAlpha(color, 0)} ${start}%`,
      `${withAlpha(color, alpha)} ${start + 3}%`,
      `${withAlpha(color, alpha)} ${start + 6}%`,
      `${withAlpha(color, 0)} ${start + 9}%`,
    ];
  });
  return `linear-gradient(155deg, ${stops.join(", ")})`;
}
