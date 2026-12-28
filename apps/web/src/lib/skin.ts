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
  sora: '"Sora Variable", ui-sans-serif, system-ui, sans-serif',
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

/** Controls that turn fully round in a `pill` theme. Multi-line fields keep their corners. */
const PILL = [
  ".btn",
  '[data-slot="input"]',
  '[data-slot="native-select"]',
  '[data-slot="select"]',
  '[data-slot="tabs-list"]',
  '[data-slot="tabs-trigger"]',
  ".calendar-search",
  ".calendar-icon-button",
  ".calendar-today-button",
  ".calendar-primary-action",
  ".calendar-view-segments",
  ".calendar-view-segments button",
  ".calendar-view-select",
  ".calendar-filter-select",
  ".calendar-date-navigation button",
];
/** Bars that stay on screen while the page scrolls under them. */
const GLASS_BARS = [
  ".site-header",
  ".admin-sidebar",
  ".admin-tabbar",
  ".page-heading",
  ".calendar-filters",
];
/** Large panels the page's artwork shows through, a little more opaque than the bars. */
const GLASS_PANES = [".salon-calendar", ".salon-calendar .bg-surface", ".commerce-section-nav"];
/** Wrappers that only repeat the page colour and would hide the artwork. */
const CLEAR = [".calendar-workbench", ".calendar-main"];
/** Floating layers: menus, popovers, dialogs and sheets. */
const GLASS_LAYERS = [
  '[data-slot="popover-content"]',
  '[data-slot="menu-content"]',
  '[data-slot="dialog-content"]',
  '[data-slot="sheet-content"]',
];

/** A light veil over the artwork, so text on glass stays readable. */
const GLOW_FIXED =
  "linear-gradient(color-mix(in srgb, var(--bg) 35%, transparent), color-mix(in srgb, var(--bg) 35%, transparent))";

/**
 * The `glow` artwork: one soft ribbon per colour, side by side, sweeping up across the page and
 * blurred, so the glass bars over it pick up its colour.
 */
export function ribbons(colors: readonly string[], opacity: number): string {
  const strokes = colors
    .map((color, index) => {
      const y = index * 74;
      const path = `M-160 ${980 + y} C260 ${980 + y} 240 ${560 + y} 640 ${520 + y} S1040 ${250 + y} 1240 ${170 + y} S1560 ${-40 + y} 1800 ${-60 + y}`;
      return `<path d="${path}" stroke="${color}"/>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice"><defs><filter id="b" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="22"/></filter></defs><g fill="none" stroke-width="64" stroke-linecap="round" opacity="${opacity}" filter="url(#b)">${strokes}</g></svg>`;
}

const rule = (selector: string, selectors: string[], body: string[]) =>
  `${selector} :is(${selectors.join(", ")}) {\n${body.map((line) => `  ${line}`).join("\n")}\n}\n`;

/**
 * The rules for a theme's `effects`, scoped to its skin so no other theme changes. Glass keeps
 * an opaque fallback where `backdrop-filter` is missing, and motion waits for the visitor to
 * allow it. Content rises in without keeping a transform, which would trap sticky and fixed
 * children.
 */
function effectsCss(theme: ThemeDefinition): string {
  const { pill, glass, motion, glow } = theme.effects;
  const selector = `:root[data-skin="${theme.id}"]`;
  const rules: string[] = [];
  if (pill) rules.push(rule(selector, PILL, ["border-radius: 999px;"]));
  if (glass)
    rules.push(`@supports (backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)) {
${[
  rule(selector, GLASS_BARS, [
    "background: color-mix(in srgb, var(--bg) 68%, transparent);",
    "-webkit-backdrop-filter: blur(18px) saturate(1.6);",
    "backdrop-filter: blur(18px) saturate(1.6);",
  ]),
  rule(selector, GLASS_PANES, [
    "background: color-mix(in srgb, var(--surface) 78%, transparent);",
    "-webkit-backdrop-filter: blur(20px) saturate(1.5);",
    "backdrop-filter: blur(20px) saturate(1.5);",
  ]),
  rule(selector, CLEAR, ["background: transparent;"]),
  rule(selector, GLASS_LAYERS, [
    "background: color-mix(in srgb, var(--surface) 80%, transparent);",
    "-webkit-backdrop-filter: blur(24px) saturate(1.8);",
    "backdrop-filter: blur(24px) saturate(1.8);",
  ]),
  rule(
    selector,
    ['[data-slot="dialog-overlay"]', ".sheet-backdrop"],
    ["-webkit-backdrop-filter: blur(4px);", "backdrop-filter: blur(4px);"],
  ),
]
  .join("\n")
  .replaceAll(/^(?=.)/gm, "  ")
  .trimEnd()}
}
`);
  if (glow.length > 0) {
    const art = (opacity: number) =>
      `${GLOW_FIXED}, url("data:image/svg+xml,${encodeURIComponent(ribbons(glow, opacity))}"), var(--bg)`;
    rules.push(
      rule(
        selector,
        ["body"],
        [
          `background: ${art(0.6)};`,
          "background-attachment: fixed;",
          "background-size: cover;",
          "background-position: center;",
        ],
      ),
    );
    if (theme.dark)
      rules.push(
        rule(`${selector}[data-theme="dark"]`, ["body"], [`background: ${art(0.38)};`]),
        `@media (prefers-color-scheme: dark) {\n${rule(
          `${selector}:not([data-theme])`,
          ["body"],
          [`background: ${art(0.38)};`],
        )
          .replaceAll(/^(?=.)/gm, "  ")
          .trimEnd()}\n}\n`,
      );
  }
  if (motion)
    rules.push(`@media (prefers-reduced-motion: no-preference) {
${[
  rule(
    selector,
    [".btn"],
    [
      "transition: transform 280ms cubic-bezier(0.34, 1.56, 0.64, 1), background-color 160ms, color 160ms, box-shadow 220ms;",
    ],
  ),
  rule(
    selector,
    [".btn:not(:disabled, [aria-disabled='true']):hover"],
    ["transform: translateY(-1px);"],
  ),
  rule(
    selector,
    [".btn--primary:not(:disabled):hover"],
    ["box-shadow: 0 10px 24px -12px color-mix(in srgb, var(--accent) 70%, transparent);"],
  ),
  rule(
    selector,
    [".btn:not(:disabled, [aria-disabled='true']):active"],
    ["transform: scale(0.96);"],
  ),
  rule(
    selector,
    [".admin-workspace > *", "main > .page-heading"],
    ["animation: skin-rise 420ms cubic-bezier(0.2, 0.8, 0.2, 1) backwards;"],
  ),
  rule(selector, GLASS_LAYERS, [
    "animation: skin-pop 240ms cubic-bezier(0.34, 1.4, 0.64, 1) backwards;",
  ]),
]
  .join("\n")
  .replaceAll(/^(?=.)/gm, "  ")
  .trimEnd()}
}
`);
  return rules.join("\n");
}

const KEYFRAMES = `@keyframes skin-rise {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
}

@keyframes skin-pop {
  from {
    opacity: 0;
    transform: scale(0.96);
  }
}
`;

export function themesCss(): string {
  const themes = THEMES.filter((theme) => theme.id !== DEFAULT_THEME_ID);
  const effects = themes.map(effectsCss).filter(Boolean);
  return [
    "/* Generated from packages/contracts/themes by `bun run themes`. Do not edit. */\n",
    ...themes.map(block),
    ...effects,
    ...(themes.some((theme) => theme.effects.motion) ? [KEYFRAMES] : []),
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
