/**
 * Adds shadcn/ui components (Base UI flavour) without touching Nileo's design tokens.
 *
 *   bun run ui:add popover dropdown-menu
 *
 * The shadcn CLI also writes its own colour variables into the stylesheet; those would
 * override Nileo's themes, so the stylesheets are restored afterwards. shadcn's `accent` and
 * `muted` backgrounds mean something else in Nileo, so they are rewritten to `sunken`.
 * Existing files are never overwritten: Nileo's wrappers keep their own API.
 */

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";

const root = join(import.meta.dir, "..");
const ui = join(root, "src/components/ui");
const styles = join(root, "src/styles");

/** Points shadcn's helper import at Nileo's `cn` and rewrites the clashing colour roles. */
export function adaptComponent(source: string): string {
  return source
    .replace(/from "(?:cn|@\/lib\/utils|~\/lib\/utils)"/g, 'from "~/lib/cn"')
    .replace(/\b(bg|from|via|to|border|ring|fill)-muted(?![\w-])/g, "$1-sunken")
    .replace(/\b(bg|from|via|to|border|ring|fill)-accent(?![\w-])/g, "$1-sunken");
}

async function snapshot(dir: string) {
  const files = new Map<string, string>();
  for (const name of await readdir(dir)) files.set(name, await readFile(join(dir, name), "utf8"));
  return files;
}

if (import.meta.main) {
  const names = process.argv.slice(2);
  if (names.length === 0) {
    console.error("Usage: bun run ui:add <component> [...]");
    process.exit(1);
  }
  const before = await snapshot(ui);
  const css = await snapshot(styles);
  await $`bunx --bun shadcn@4.24.1 add ${names} --yes`.cwd(root);
  for (const [name, content] of css) await writeFile(join(styles, name), content);
  // shadcn's registry lists its `cn` helper as a dependency, and the CLI installs an unrelated
  // npm package of that name; Nileo's helper is ~/lib/cn.
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (manifest.dependencies?.cn) await $`bun remove cn`.cwd(root).quiet();
  for (const [name, content] of before) {
    if ((await readFile(join(ui, name), "utf8")) !== content) {
      await writeFile(join(ui, name), content);
      console.warn(`kept Nileo's ${name}; compare it with shadcn's version by hand`);
    }
  }
  for (const name of await readdir(ui)) {
    if (before.has(name)) continue;
    const path = join(ui, name);
    await writeFile(path, adaptComponent(await readFile(path, "utf8")));
    console.log(`added ${name}`);
  }
  await $`bun fmt --no-script --print-width=100 ${ui}`.cwd(root).quiet().nothrow();
}
