# 0029. Run the web app on TanStack Redact

Status: accepted (2026-12-05)

## Decision

The web app keeps React 19 as its API and dependency, and the build swaps in the [TanStack Redact](https://tanstack.com/redact/latest) 0.3.1 runtime through its Vite plugin (`apps/web/vite.config.ts`), for both the browser and server rendering. The version is pinned.

## Why

Pages download about 36 KB less gzipped JavaScript (about 480 KB to 444 KB on `/`, `/book` and `/sign-in`).

## Consequences

- Redact is young (0.x). Rendering is synchronous: no time slicing. Its own benchmarks show some operations faster than React and others, hydration among them, slower.
- Component tests (`bun test`) run on React, not Redact. Browser suites are the check for the shipped runtime; run them before upgrading Redact.
- Redact paints a settled screen sooner, so browser locators must be unambiguous.
- React internals are not available: a library with its own renderer (React Three Fiber, for example) will not work. The 3D body uses plain three.js.

## Reverting

Remove `redact()` and `ssr: { noExternal: true }` from `apps/web/vite.config.ts`, and the `@tanstack/redact` dependency. No application code depends on it.
