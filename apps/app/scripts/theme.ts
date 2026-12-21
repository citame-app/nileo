// Writes theme.json, the app's default theme, from the shared Nileo theme (`bun scripts/theme.ts`).
// `bun scripts/theme.ts --check` fails when the file is out of date.
import { DEFAULT_THEME_ID, THEMES } from "../../../packages/contracts/src/index";
import { toNshTheme } from "../src/theme/tokens";

const path = new URL("../theme.json", import.meta.url);
const theme = THEMES.find((candidate) => candidate.id === DEFAULT_THEME_ID);
if (!theme) throw new Error(`no theme ${DEFAULT_THEME_ID}`);
const text = `${JSON.stringify(toNshTheme(theme), null, 2)}\n`;

if (process.argv.includes("--check")) {
  const current = await Bun.file(path)
    .text()
    .catch(() => "");
  if (current !== text) {
    console.error("theme.json is out of date: run `bun scripts/theme.ts`");
    process.exit(1);
  }
} else {
  await Bun.write(path, text);
}
