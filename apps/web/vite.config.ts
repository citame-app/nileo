import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { redact } from "@tanstack/redact/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { DESKTOP_PROXY_ROUTE } from "./src/server/proxy";

const apiTarget = process.env.API_INTERNAL_URL ?? "http://localhost:3000";

export default defineConfig({
  server: {
    port: 5173,
    // Dev only: production traffic goes through the Bun server's proxy (server.ts).
    proxy: {
      "/api/auth": { target: apiTarget },
      "/api": { target: apiTarget, rewrite: (path) => path.replace(/^\/api/, "") },
      [DESKTOP_PROXY_ROUTE.source]: { target: apiTarget },
    },
  },
  resolve: { tsconfigPaths: true },
  // Redact (docs/adr/0029) replaces the React runtime; server dependencies are bundled so their
  // React imports are redirected too.
  ssr: { noExternal: true },
  // The Content Security Policy only allows fonts from our own files (`font-src 'self'`), so small
  // ones must not be inlined as data URLs.
  build: { assetsInlineLimit: (file) => (/\.woff2?$/.test(file) ? false : undefined) },
  plugins: [tailwindcss(), tanstackStart(), viteReact(), redact()],
});
