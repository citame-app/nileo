/**
 * Reads every theme file in `themes/`, fills in what each leaves out and writes the catalogue
 * the apps read. Fails on a file that is not a valid theme or that repeats an id.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { completeTheme, orderThemes, type ThemeDefinition, themeSourceSchema } from "../src/themes";

/** Lets an editor check and complete a theme file as it is written. */
export const SCHEMA_FILE = "theme.schema.json";
export const schemaText = () =>
  `${JSON.stringify(z.toJSONSchema(themeSourceSchema, { io: "input", unrepresentable: "any" }), null, 2)}\n`;

export async function buildCatalogue(): Promise<ThemeDefinition[]> {
  const folder = join(import.meta.dir, "../themes");
  const themes: ThemeDefinition[] = [];
  for (const file of readdirSync(folder)
    .filter((name) => name.endsWith(".json") && name !== SCHEMA_FILE)
    .sort()) {
    try {
      themes.push(completeTheme(await Bun.file(join(folder, file)).json()));
    } catch (error) {
      throw new Error(`themes/${file}: ${error instanceof Error ? error.message : error}`);
    }
  }
  const ids = themes.map((theme) => theme.id);
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  if (repeated) throw new Error(`The theme id "${repeated}" is used twice`);
  return orderThemes(themes);
}

export const catalogueText = (themes: ThemeDefinition[]) => `${JSON.stringify(themes, null, 2)}\n`;

if (import.meta.main) {
  const themes = await buildCatalogue();
  await Bun.write(join(import.meta.dir, "../src/themes.catalogue.json"), catalogueText(themes));
  await Bun.write(join(import.meta.dir, "../themes", SCHEMA_FILE), schemaText());
  console.log(`${themes.length} themes: ${themes.map((theme) => theme.id).join(", ")}`);
}
