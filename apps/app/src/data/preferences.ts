/**
 * What the user chose on this device: the theme (the same catalog as the web, ADR 0031), light,
 * dark or the system's appearance, and the language. Applied at launch, before the first frame
 * that shows the user's data.
 */
import { DEFAULT_THEME_ID, findTheme, type ThemeEffects } from "@sob/contracts";
import { locale, Storage, setColorScheme, setTheme, signal } from "nsh";
import { setLocale } from "nsh/i18n";
import { toNshTheme } from "../theme/tokens";

export type Appearance = "system" | "light" | "dark";
export type Language = "system" | "es" | "en";

const KEY = "citame.preferences";

interface Stored {
  themeId: string;
  appearance: Appearance;
  language: Language;
}

const DEFAULTS: Stored = { themeId: DEFAULT_THEME_ID, appearance: "system", language: "system" };

export const themeId = signal(DEFAULTS.themeId);
export const appearance = signal<Appearance>(DEFAULTS.appearance);
export const language = signal<Language>(DEFAULTS.language);
/** What the chosen theme draws beyond its colours: round controls, glass, motion and a glow. */
export const themeEffects = signal<ThemeEffects>({
  pill: false,
  glass: false,
  motion: false,
  glow: [],
});

function applyTheme(id: string) {
  const theme = findTheme(id) ?? findTheme(DEFAULT_THEME_ID);
  // The default is `nsh.json`'s theme already; only another needs setting.
  setTheme(theme && theme.id !== DEFAULT_THEME_ID ? toNshTheme(theme) : null);
  if (theme) themeEffects.set(theme.effects);
  // A theme with one palette only is meant to be seen in it (a dark-only theme stays dark).
  const only = theme && !(theme.light && theme.dark) ? (theme.dark ? "dark" : "light") : null;
  setColorScheme(only ?? appearance());
}

function applyLanguage(value: Language) {
  setLocale(value === "system" ? null : value);
}

async function save() {
  const stored: Stored = { themeId: themeId(), appearance: appearance(), language: language() };
  await Storage.setItem(KEY, JSON.stringify(stored)).catch(() => undefined);
}

export async function loadPreferences(): Promise<void> {
  let stored = DEFAULTS;
  try {
    const raw = await Storage.getItem(KEY);
    if (raw) stored = { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Stored>) };
  } catch {
    stored = DEFAULTS;
  }
  themeId.set(stored.themeId);
  appearance.set(stored.appearance);
  language.set(stored.language);
  applyTheme(stored.themeId);
  applyLanguage(stored.language);
}

export function chooseTheme(id: string) {
  themeId.set(id);
  applyTheme(id);
  void save();
}

export function chooseAppearance(value: Appearance) {
  appearance.set(value);
  applyTheme(themeId());
  void save();
}

export function chooseLanguage(value: Language) {
  language.set(value);
  applyLanguage(value);
  void save();
}

/** The locale dates and amounts are written in: the language shown, in the device's region. */
export function displayLocale(): string {
  const chosen = language();
  const device = locale();
  if (chosen === "system") return device;
  const region = device.split("-")[1];
  return region ? `${chosen}-${region}` : chosen === "es" ? "es-ES" : "en-GB";
}
