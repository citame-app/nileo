import { resolve } from "node:path";
import { build } from "esbuild";

// Only serve paths produced by the web build. Fiscal declarations can be added to
// the private _nileo directory, but users must retrieve them through the API.
const assets = Array.from(
  new Bun.Glob("**/*").scanSync({
    cwd: "dist/web/client",
    onlyFiles: true,
  }),
)
  .filter((path) => !path.startsWith("_nileo/"))
  .sort();

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/entry/worker.mjs",
  platform: "node",
  target: "es2023",
  format: "esm",
  conditions: ["workerd", "worker"],
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    Bun: "undefined",
    NILEO_PUBLIC_FILES: JSON.stringify(assets.map((path) => "/" + path)),
  },
  alias: { "#nileo-ssr": resolve("dist/web/server/server.js") },
  bundle: true,
  minify: true,
  keepNames: true,
  external: ["cloudflare:*"],
  plugins: [
    {
      name: "nileo-platform",
      setup(builder) {
        builder.onResolve({ filter: /\/clients\/photo-image$|^\.\/photo-image$/ }, () => ({
          path: resolve("src/photos.ts"),
        }));
      },
    },
  ],
});
