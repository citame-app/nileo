/**
 * Rebuilds the shared theme catalogue from `packages/contracts/themes` and then rewrites
 * `src/styles/themes.css` from it.
 */
import { join } from "node:path";

const contracts = join(import.meta.dir, "../../../packages/contracts");
const built = Bun.spawnSync(["bun", "scripts/themes.ts"], {
  cwd: contracts,
  stdio: ["inherit", "inherit", "inherit"],
});
if (built.exitCode !== 0) process.exit(built.exitCode ?? 1);
// Read after the catalogue is written, so the CSS follows the new one.
const { themesCss } = await import("../src/lib/skin");
await Bun.write(join(import.meta.dir, "../src/styles/themes.css"), themesCss());
