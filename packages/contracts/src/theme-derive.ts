/**
 * Turns a short theme file into a full one. A theme only has to say its background, text and
 * accent colours; every other role (surfaces, borders, the side rail, status colours…) is mixed
 * from them and nudged until it reads at WCAG AA. Any role the file does give wins.
 */
import { z } from "zod";

const color = z.string().regex(/^#[0-9a-f]{6}$/);

export const PALETTE_ROLES = [
  "bg",
  "surface",
  "surfaceSunken",
  "border",
  "borderStrong",
  "fg",
  "fgMuted",
  "accent",
  "accentHover",
  "accentFg",
  "accentText",
  "accentSoft",
  "accentSoftFg",
  "ring",
  "dangerSoft",
  "dangerFg",
  "successSoft",
  "successFg",
  "warningSoft",
  "warningFg",
  "rail",
  "railFg",
  "railMuted",
  "railActive",
] as const;
export type PaletteRole = (typeof PALETTE_ROLES)[number];

/** A palette in a theme file: three colours, the rest optional. */
export const paletteSourceSchema = z.strictObject({
  bg: color,
  fg: color,
  accent: color,
  ...Object.fromEntries(
    PALETTE_ROLES.filter((role) => !["bg", "fg", "accent"].includes(role)).map((role) => [
      role,
      color.optional(),
    ]),
  ),
}) as z.ZodType<Partial<Record<PaletteRole, string>> & { bg: string; fg: string; accent: string }>;
export type PaletteSource = z.infer<typeof paletteSourceSchema>;

type Rgb = [number, number, number];

const parse = (hex: string): Rgb =>
  [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const format = (rgb: Rgb) =>
  `#${rgb
    .map((v) =>
      Math.round(Math.min(255, Math.max(0, v)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

/** `a` moved `amount` (0–1) of the way to `b`. */
export function mix(a: string, b: string, amount: number): string {
  const [x, y] = [parse(a), parse(b)];
  return format(x.map((v, i) => v + ((y[i] as number) - v) * amount) as Rgb);
}

function luminance(hex: string): number {
  const linear = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = parse(hex).map(linear) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** `ink` darkened or lightened, as little as it takes, to read at `ratio` on `ground`. */
export function readable(ink: string, ground: string, ratio = 4.5): string {
  if (contrast(ink, ground) >= ratio) return ink;
  const toward = luminance(ground) > 0.18 ? "#000000" : "#ffffff";
  for (let step = 1; step <= 20; step += 1) {
    const next = mix(ink, toward, step / 20);
    if (contrast(next, ground) >= ratio) return next;
  }
  return toward;
}

/** Status hues every theme shares, tinted towards its own background. */
const STATUS = { danger: "#c62828", success: "#2e7d32", warning: "#b26a00" } as const;

export function derivePalette(source: PaletteSource): Record<PaletteRole, string> {
  const { bg, fg, accent } = source;
  const dark = luminance(bg) < 0.18;
  const white = "#ffffff";
  const black = "#000000";
  const surface = source.surface ?? (dark ? mix(bg, fg, 0.05) : mix(bg, white, 0.7));
  const surfaceSunken = source.surfaceSunken ?? (dark ? mix(bg, black, 0.3) : mix(bg, fg, 0.05));
  const accentSoft = source.accentSoft ?? mix(dark ? surface : bg, accent, dark ? 0.2 : 0.12);
  const rail = source.rail ?? (dark ? mix(bg, black, 0.35) : mix(fg, accent, 0.1));
  const railFg = source.railFg ?? readable(mix(rail, white, 0.86), rail, 7);
  const derived: Record<PaletteRole, string> = {
    bg,
    surface,
    surfaceSunken,
    border: mix(bg, fg, dark ? 0.16 : 0.13),
    borderStrong: readable(mix(bg, fg, 0.5), bg, 3),
    fg: readable(fg, surface, 7),
    fgMuted: readable(readable(mix(fg, bg, 0.3), bg), surface),
    accent,
    accentHover: mix(accent, dark ? white : black, 0.15),
    accentFg: contrast(white, accent) >= contrast("#111111", accent) ? white : "#111111",
    accentText: readable(readable(accent, bg), surface),
    accentSoft,
    accentSoftFg: readable(mix(accent, fg, 0.3), accentSoft),
    ring: accent,
    dangerSoft: mix(bg, STATUS.danger, dark ? 0.22 : 0.1),
    dangerFg: "",
    successSoft: mix(bg, STATUS.success, dark ? 0.22 : 0.1),
    successFg: "",
    warningSoft: mix(bg, STATUS.warning, dark ? 0.22 : 0.12),
    warningFg: "",
    rail,
    railFg,
    railMuted: readable(mix(railFg, rail, 0.3), rail),
    railActive: mix(rail, railFg, 0.12),
  };
  for (const status of ["danger", "success", "warning"] as const) {
    const hue = dark ? mix(STATUS[status], white, 0.45) : STATUS[status];
    derived[`${status}Fg`] = readable(hue, derived[`${status}Soft`]);
  }
  const given = Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined),
  ) as Partial<Record<PaletteRole, string>>;
  return { ...derived, ...given };
}
