import { rm } from "node:fs/promises";
import { $ } from "bun";
import manifest from "./package.json";

await rm(new URL("./dist", import.meta.url), { recursive: true, force: true });
await $`bun --bun tsc -p tsconfig.build.json`;
for (const standalone of [false, true]) {
  const build = await Bun.build({
    entrypoints: standalone ? ["./src/index.ts"] : ["./src/index.ts", "./src/client.ts"],
    outdir: "./dist",
    format: "esm",
    target: "browser",
    minify: standalone,
    splitting: !standalone,
    naming: standalone ? "booking.js" : "[name].[ext]",
    external: standalone ? [] : Object.keys(manifest.dependencies),
  });
  if (!build.success) throw new AggregateError(build.logs, "Booking bundle failed");
}

const notices = [];
for (const name of [
  ...Object.keys(manifest.dependencies),
  "lit-html",
  "lit-element",
  "@lit/reactive-element",
]) {
  const dir = import.meta.resolve(name, import.meta.resolve("lit"));
  let path = new URL("./", dir);
  while (!(await Bun.file(new URL("package.json", path)).exists())) {
    const parent = new URL("../", path);
    if (parent.href === path.href) throw new Error("Missing package metadata for " + name);
    path = parent;
  }
  notices.push(name + "\n" + (await Bun.file(new URL("LICENSE", path)).text()));
}
await Bun.write("dist/THIRD_PARTY_LICENSES.txt", notices.join("\n\n"));
