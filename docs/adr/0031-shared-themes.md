# 0031. One theme catalogue for web and desktop

Date: 2026-12-05. Status: accepted.

## Decision

Themes are data: one JSON file each in `packages/contracts/themes/`, with semantic roles rather than
component styles. The web turns them into CSS custom properties; the desktop embeds them at build
time. The chosen theme is stored per user on the server. See [themes](../themes.md).

The desktop applies themes through its own `theme` module, because its views are its own. It does not
drive gpui-kit's `Theme`: no gpui-kit component is rendered yet. Whoever adds the first one must map
the active theme into it.

## Consequences

- A theme added on the server is shown as the default by an older desktop build.
- The desktop's default colours now come from the web's, so they differ slightly from before.
- Themes ship with the code; there is no visual editor or per-salon upload.
