# 0033. One Native Shell app for the centre on phones and desktops

Date: 2026-12-09. Status: accepted.

## Context

The centre's team works from the web dashboard and from Nileo Desktop (GPUI, ADR 0030), which only
runs on desktops. Staff and owners asked for an app on their phones (iOS and Android) that covers
everything the dashboard does, with push notifications. Clients keep the web for now.

The API only accepts bearer tokens from Nileo Desktop, for a fixed list of routes
(`DESKTOP_PROXY_ROUTE`): the desktop works offline against `/sync` and its token was scoped to what
that client needs. There is no push notification support anywhere.

## Decision

**Framework.** Build one app, `apps/app`, with [Native Shell](https://nsh.dev) (NSH, by the authors
of GPUI Kit): TSX on NSH's QuickJS runtime, drawn with each platform's own views (UIKit, Android
views, AppKit, Win32, GTK 4), with Rust crates of its own (`apps/app/ext/*`) where TSX is not
enough. The same code base targets iOS, Android, macOS, Windows and Linux. It imports
`@sob/contracts` directly (Zod runs on QuickJS) and shares the typed API client with the web through
`@sob/api-client`.

**Who.** Staff and owners only. A client account that signs in is refused with a link to the web.
What each screen shows follows `permissionsFor(role, accessPreset)`, as the dashboard's navigation
does; the API keeps enforcing every permission itself.

**Sign-in.** A first-party public OAuth client, `sob-app`, with PKCE and the scope `app:sign-in`:

- Phones open `/api/auth/oauth2/authorize` in the system browser and come back through the
  `citame://oauth/callback` redirect; desktops use a loopback redirect, as Nileo Desktop does.
- After the code exchange the app links the device with an Ed25519 key kept in the platform's
  secure store (Keychain, Android Keystore, Windows Credential Manager, Secret Service) and from then
  on asks for short-lived access tokens with a signed nonce, exactly like the desktop device flow.
  Losing the phone means revoking the device from the web, which already lists linked devices.
- A `sob-app` token is accepted on every route a staff or owner session cookie is accepted on:
  the routes enforce role and permissions, so the token adds no power a signed-in browser does not
  have. It is refused for client accounts and on `/sync` (the app talks to the API online).

**Push notifications (optional).** Devices register their push token at `PUT /me/push-devices/:id`
(platform, provider, token, language). When the staff inbox gets an item, the worker also sends it
to the user's devices through Firebase Cloud Messaging (HTTP v1, Android and iOS) when
`FCM_SERVICE_ACCOUNT` is set, or straight to APNs for iOS when the APNs key is set; with neither
configured, push is off and the in-app inbox is the only channel. Each user chooses which kinds of
notice reach their phone. Payloads carry ids, never client data beyond what the notification text
shows.

## Consequences

- Nileo Desktop (GPUI) stays until the NSH app matches it on desktops, offline work included; the
  NSH app reuses `sob-core` (SQLite outbox and sync) through a Rust crate for that step.
- NSH is pre-1.0 (0.10.1): every minor release may break the app. Upgrades are deliberate, pinned in
  `apps/app/nsh.json`, and checked with `nsh test`.
- iOS and macOS builds need a Mac with Xcode; Android, Linux and Windows build anywhere NSH runs.
- A stolen phone with an unlocked app is as dangerous as an open browser session; device revocation
  and short token lifetimes bound it.
