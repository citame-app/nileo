/**
 * Turns the shared theme catalogue into CSS. The default theme lives in `styles/tokens.css`;
 * every other one gets a `:root[data-skin]` block in the generated `styles/themes.css`.
 */
import {
  DEFAULT_THEME_ID,
  findTheme,
  THEMES,
  type ThemeDefinition,
  type ThemeFont,
} from "@sob/contracts";
import type { Theme } from "./theme";

export const FONT_STACKS: Record<ThemeFont, string> = {
  "nunito-sans":
    '"Nunito Sans Variable", "Nunito Sans Fallback", "Nunito Sans Fallback Android", ui-sans-serif, system-ui, sans-serif',
  lora: '"Lora Variable", "Lora Fallback", ui-serif, "Iowan Old Style", Georgia, serif',
  inter: '"Inter Variable", ui-sans-serif, system-ui, sans-serif',
  "dm-sans": '"DM Sans", ui-sans-serif, system-ui, sans-serif',
  "playfair-display": '"Playfair Display Variable", ui-serif, Georgia, serif',
};

export const cssName = (role: string) =>
  role === "surfaceSunken"
    ? "surface-sunken"
    : role.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

const rem = (px: number) => `${px / 16}rem`;

/** Public pages have their own roles; point them at the theme's. */
const PUBLIC_ROLES = {
  bg: "--bg",
  surface: "--surface",
  ink: "--fg",
  muted: "--fg-muted",
  accent: "--accent",
  "accent-ink": "--accent-fg",
  action: "--accent",
  "action-ink": "--accent-fg",
  "inv-bg": "--rail",
  "inv-surface": "--rail-active",
  "inv-ink": "--rail-fg",
  "inv-muted": "--rail-muted",
  "inv-accent": "--rail-fg",
  "inv-accent-ink": "--rail",
  "inv-action": "--rail-fg",
  "inv-action-ink": "--rail",
};

function block(theme: ThemeDefinition): string {
  const palette = theme.light ?? theme.dark;
  const { fonts, radius } = theme;
  const lines = [
    `color-scheme: ${theme.light ? "light" : "dark"};`,
    ...Object.entries(palette ?? {}).map(([role, value]) => `--${cssName(role)}: ${value};`),
    ...Object.entries(PUBLIC_ROLES).map(([role, source]) => `--p-${role}: var(${source});`),
    `--font-sans: ${FONT_STACKS[fonts.text]};`,
    `--font-text: ${FONT_STACKS[fonts.text]};`,
    `--font-display: ${FONT_STACKS[fonts.display]};`,
    `--display-weight: ${fonts.displayWeight};`,
    ...Object.entries(radius).map(([size, px]) => `--radius-${size}: ${rem(px)};`),
    `--radius-scale: ${Number((radius.md / 6).toFixed(4))};`,
    ...(fonts.baseSize === 16 ? [] : [`font-size: ${(fonts.baseSize / 16) * 100}%;`]),
  ];
  const selector = `:root[data-skin="${theme.id}"]`;
  const base = `${selector} {\n${lines.map((line) => `  ${line}`).join("\n")}\n}\n`;
  if (!theme.light || !theme.dark) return base;

  const dark = [
    "color-scheme: dark;",
    ...Object.entries(theme.dark).map(([role, value]) => `--${cssName(role)}: ${value};`),
  ].join("\n  ");
  return `${base}
${selector}[data-theme="dark"] {
  ${dark}
}

@media (prefers-color-scheme: dark) {
  ${selector}:not([data-theme]) {
    ${dark.replaceAll("\n", "\n  ")}
  }
}
`;
}

export function themesCss(): string {
  return [
    "/* Generated from packages/contracts/themes by `bun run themes`. Do not edit. */\n",
    ...THEMES.filter((theme) => theme.id !== DEFAULT_THEME_ID).map(block),
  ].join("\n");
}

/**
 * What the document needs: which skin (none for the default) and which color mode. A theme with
 * a single palette decides the mode; otherwise the visitor's own light or dark choice stands.
 */
export function skinOf(themeId: string | undefined, chosenMode: Theme | undefined) {
  const theme = findTheme(themeId) ?? (THEMES[0] as ThemeDefinition);
  const fixed: Theme | undefined =
    theme.light && theme.dark ? undefined : theme.light ? "light" : "dark";
  return {
    theme,
    skin: theme.id === DEFAULT_THEME_ID ? undefined : theme.id,
    mode: fixed ?? chosenMode,
    fixedMode: fixed !== undefined,
  };
}
