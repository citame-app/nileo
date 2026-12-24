# Themes

A theme sets colours, fonts, base text size and corner radius for the web and the desktop app. Each
one is a JSON file in `packages/contracts/themes/`, validated by `packages/contracts/src/themes.ts`.

| id | name (es) | modes | fonts (display / text) |
| --- | --- | --- | --- |
| `citame` (default) | Nileo | light and dark | Lora / Nunito Sans |
| `prisma` | Prisma | light and dark | DM Sans / DM Sans |
| `salvia` | Salvia | light | Inter / Inter |
| `arena` | Arena | light | Playfair Display / Nunito Sans |
| `medianoche` | Medianoche | dark | Inter / Inter |
| `carbon` | Carbón y oro | dark | Playfair Display / Inter |

A theme with a single palette fixes light or dark and hides the toggle.

## Add a theme

1. Copy a file in `packages/contracts/themes/` and give it a new `id` and name.
2. Import it and add it to `THEMES` in `packages/contracts/src/themes.ts`.
3. Run `bun run --cwd apps/web themes` to regenerate `apps/web/src/styles/themes.css`.
4. Run `bun test` in `packages/contracts` (contrast), `bun run test` in `apps/web` and
   `cargo test --workspace` in `apps/desktop`. One desktop test counts the shipped themes; update it.

The desktop reads the whole folder at build time, so it needs a rebuild but no code change.

### A new font

Add its id to `THEME_FONTS` (contracts), its stack to `FONT_STACKS` (`apps/web/src/lib/skin.ts`) and
its `@fontsource` import to `apps/web/src/styles/app.css`. For the desktop add regular and bold TTF
files and the licence to `apps/desktop/crates/app/assets/fonts/`, then register both the files and
the family name in `crates/app/src/theme.rs`.

## Where the choice lives

- Chosen on the web under Account → Profile → Appearance (the dashboard's account menu links there).
- Stored per user (`user_appearance`), read and written at `GET`/`PUT /me/appearance`, and included
  in `/me` so the server renders the page already themed.
- The desktop fetches it on each sync cycle and keeps it in its local replica, so it applies offline.
  The desktop has no theme picker of its own.

The default theme's web values are written in `apps/web/src/styles/tokens.css`; a test keeps them
equal to `citame.json`.
