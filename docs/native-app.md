# Nileo app (Native Shell) plan

The decision and its reasons are in [ADR 0033](adr/0033-native-shell-app.md). This file tracks the
scope and the order of work. Everything is built in parallel where it does not depend on another
part; the phases are the order in which areas become usable.

## Layout

| Path                                | What                                                                                                                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/app`                          | The NSH app: `nsh.json`, `App.tsx`, `src/` (TSX), `locales/app.yml` (en, es), `theme.json`, tests                                                                                  |
| `apps/app/ext/citame-native`        | Rust nshm: the Ed25519 device key in the secure store, its proof signatures, and the desktops' loopback sign-in listener                                                           |
| `apps/app/ext/citame-fcm`           | Rust nshm: Firebase Cloud Messaging binding for `nsh-extra`'s `Push` on Android, its Java messaging service and `scripts/android-libs.ts` (Firebase's libraries and configuration) |
| `apps/app/assets/brand`             | The app icon, adaptive icon layers and launch image (PNGs rendered from the SVGs beside them, the web's brand mark)                                                                |
| `packages/api-client`               | The typed API client shared by the web and the app (moved from `apps/web/src/lib/api`)                                                                                             |
| `apps/api/src/oauth/app-devices.ts` | `sob-app` device linking and tokens                                                                                                                                                |
| `apps/api/src/modules/push`         | Push devices, preferences and delivery (FCM, APNs)                                                                                                                                 |

## Phase 0: foundation

- [x] API: `sob-app` OAuth client, `app:sign-in` scope, device link and token, bearer accepted for
      staff and owners, refused for clients and `/sync` (see [Sign-in](#sign-in)).
- [x] API: push devices (`/me/push-devices`), push preferences, delivery of staff inbox items
      through FCM / APNs when configured.
- [x] `@sob/api-client` extracted from the web, used by both.
- [x] App shell: sign-in, theme tokens from `@sob/contracts` themes (light and dark), English and
      Spanish, navigation by role and permissions, sign out, linked device.
- [x] Agenda: day view (own or the whole team), appointment detail, status changes (completed,
      no-show, cancelled), pull to refresh.
- [x] Agenda: week view (sticky day headers), date strip, date picker, swipe between days.
- [ ] Agenda: "arrived" (the API has no such status yet; see [Arrived](#arrived)).
- [x] Notifications: inbox (archive, unarchive), push registration on iOS and macOS (APNs),
      per-kind switches, a pressed notification opens the appointment.
- [x] Push on Android: the `ext/citame-fcm` binding (Firebase Cloud Messaging, nsh-extra's
      `PushProvider`). A package built without `google-services.json` has no binding, and the app
      says notifications are unavailable on Android ([Release](#release)).
- [x] Desktop sign-in through the loopback redirect (`http://127.0.0.1:<port>/callback`,
      `citame-native`'s `Loopback`); the phones keep the `citame://` scheme.
- [x] Shell robustness: a page that throws shows a retry screen (the rest of the app keeps
      working), a strip says when the device is offline or the salon's Nileo does not answer
      (with a retry), a disconnected device goes back to sign-in saying why, and coming back to
      the front (or back online) checks the device and refreshes the inbox.
- [x] Release readiness: icon, adaptive icon and launch screens from the brand mark, version and
      build number, Android release signing, iOS settings, the `citame` scheme, CI
      (`.github/workflows/app.yml`).

## Phase 1: daily work

- [x] New booking: an existing client or a new one (walk-ins), a family member of the client as
      the attendee, services or a fixed-price combination (at its reviewed price), professional,
      a free time or another time inside the minimum notice (`override`), weekly or monthly
      series (dates reviewed with `POST /appointments/series/preview` before booking); reschedule.
- [x] Waitlist desk (offers made by the API: accept, decline, cancel; book another time).
- [x] Clients: directory, search, detail (history, notes, tags and booking access, birthday,
      address and tax ID, care sheet with IPL sessions, private photos), create, edit (with the
      `updatedAt` shown; 409 reloads and says so) and delete (managers, after confirming).
- [x] Messages with clients, paging back to older messages.
- [x] WhatsApp desk: owners open it from Messages; the connected number, which automatic
      messages go by WhatsApp (with their Meta template) and the latest sends with Meta's
      delivery state (`GET /admin/whatsapp/desk`). Clients cannot write to the salon by WhatsApp
      through Nileo, so the desk only reads; connecting and choosing templates stay in Settings.
- [x] Time clock (own punches, recorded with `source: "app"`; corrections stay with managers).

### Phase 1 follow-ups

- New booking, still web-only: intake forms (the API answers `intake_required` and the app says
  to book from the web), service variants and add-ons, multi-step visits, home visits, booking
  protection terms (deposits) and promotions. A series cannot combine with a fixed-price
  combination (the API refuses it too).
- Clients, still web-only: merge, import and export, linked profiles, family management (the app
  books for existing members), the body map (adding or moving marks) and the care profile, a
  photo's caption, date or removal, and the client discount.
- API (done): `PATCH /admin/clients/:id` takes `expectedUpdatedAt` and answers 409
  `version_conflict` when the client changed since; `TimeClockPunch.source` takes `app`
  (migration `0155_time_clock_app_source`); `messages.thread(clientId, signal, before)` pages back
  and the team's thread pages carry `clientName`; the API client's `appointments.create` type
  takes `clientId` / `client`.
- Headless tests cannot press the phone tab bar, so tab-to-tab flows are tested in the desktop
  layout (sidebar); check the phone layout on a device.

### Arrived

The API has four appointment statuses (`booked`, `completed`, `cancelled`, `no_show`); a fifth one
would ripple through availability, reports, commissions, sync and the desktop's
`AppointmentStatus`. An arrival is better kept beside the status:

- `appointment.arrived_at` (timestamptz, nullable) and `arrived_by` (user id), with a migration.
- `POST /appointments/:id/arrival` and `DELETE /appointments/:id/arrival` (undo), each with the
  `version` shown (409 when stale), for `editCalendar` (a professional for their own
  appointments); only for a `booked` appointment on the salon's current day. Audited, a sync
  change and a live calendar event like other updates.
- `arrivedAt` in `appointmentSchema` and `calendarAppointmentSchema`, cleared when the
  appointment is moved to another day or cancelled.
- Then the app marks "arrived" in the appointment's actions and shows it on the agenda.

## Phase 2: money

- [x] Checkout and point of sale, payments, refunds, unpaid receipts, one payment for a whole
      visit, card terminals and payment notifications. Paying online by card or Bizum and printing
      continue in the browser; bank reconciliation and gift cards of another centre of the chain
      stay on the web.
- [x] Cash register sessions.
- [x] Gift cards, passes and memberships, rewards and stamp cards.

## Phase 3: running the centre (owner and managers)

- [ ] Services and combinations, resources, peak prices.
- [ ] Team: accounts and access, working hours, time off, date shifts, capacity, portraits.
- [ ] Reports and accounting (commissions, payouts, profitability).
- [ ] Marketing campaigns, reviews and portfolio.
- [ ] Inventory.
- [ ] Settings: salon profile, booking policy, notifications, email delivery, WhatsApp, API keys,
      fiscal, home visits, chain of centres, external calendars.

## Phase 4: desktops

- [ ] Offline work through `sob-core` (SQLite outbox and `/sync`), as Nileo Desktop does.
- [ ] Packages for macOS, Windows and Linux; then Nileo Desktop (GPUI) is retired.

## Sign-in

The wire protocol of the `sob-app` client. Shapes are Zod schemas in
`packages/contracts/src/oauth.ts`; `BASE` is the API origin (`BETTER_AUTH_URL`) and
`RESOURCE = BASE/api/auth/app`.

1. **Authorize** in the system browser (phones) or the default browser with a loopback listener
   (desktops: `citame-native`'s `Loopback` listens on `127.0.0.1` and a port the system picks,
   answers only `GET /callback` with the request's `state`, shows a page in the app's language
   and closes; a new sign-in or "cancel" stops it, and it gives up after ten minutes): `GET BASE/api/auth/oauth2/authorize` with `response_type=code`,
   `client_id=sob-app`, `redirect_uri=citame://oauth/callback` (or
   `http://127.0.0.1:<port>/callback`), `scope=app:sign-in`, `resource=RESOURCE`, `state`,
   `code_challenge` (S256 of a 43 to 128 character verifier) and `code_challenge_method=S256`. The
   person signs in and approves the consent screen; the browser returns to the redirect URI with
   `code` and `state`, or with `error`.
2. **Exchange** at `POST BASE/api/auth/oauth2/token` (form encoded): `grant_type=authorization_code`,
   `client_id=sob-app`, `code`, `code_verifier`, the same `redirect_uri` and `resource=RESOURCE`. The
   answer carries `access_token` (an ES256 JWT for `RESOURCE`, about 15 minutes) and no refresh
   token. This token only enrolls a device; the API refuses it everywhere else.
3. **Link** once: create an Ed25519 key pair in the secure store, then
   `POST BASE/api/auth/app/link` with `Authorization: Bearer <access_token>` and
   `{ "label": "Ana · Pixel 9", "publicKey": "<raw 32-byte key, base64url, no padding>" }`. The
   label is 1 to 80 characters without control characters. Answer `{ "deviceId": "<uuid>" }`.
   Repeating the call with the same token and key returns the same id; a different key gets 403.
4. **Token** whenever the access token is missing or about to expire:
   `POST BASE/api/auth/app/token` with
   `{ "deviceId", "issuedAt": <Unix seconds>, "nonce": "<32 random bytes, base64url>", "signature" }`.
   `signature` is the base64url Ed25519 signature (64 bytes) of the UTF-8 bytes of these lines
   joined by `\n`, without a trailing newline:

   ```text
   citame-app-v1
   <RESOURCE>
   <deviceId>
   token
   <issuedAt>
   <nonce>
   ```

   `issuedAt` must be within 120 seconds of the server clock and each nonce is accepted once.
   Answer `{ "access_token": "ca1.<jwt>", "expires_in": <seconds, at most 900>, "token_type": "Bearer" }`.
5. **Call the API** with `Authorization: Bearer ca1.…` and no cookie or `Origin`. Every route a
   signed-in staff or owner browser can use is open; the route's own role and permission checks
   apply. On 401, get a new token (step 4); if that answers 404 the device was disconnected and the
   app must sign in again from step 1.
6. **Disconnect** from the app with `POST BASE/api/auth/app/revoke` and a proof whose action
   line is `revoke` (204). People can also disconnect app devices on the web under
   **My account → Profile → Linked devices** (`GET` / `DELETE /me/desktop-devices`, where app
   devices have `"kind": "app"`), or remove the whole Nileo app connection.

Errors use `{ "error": { "code", "message" } }`:

| Status                 | When                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400 `validation_error` | Malformed body, label or public key                                                                                                                                                                                 |
| 401 `unauthorized`     | Link without a valid `sob-app` OAuth token ("Invalid app authorization"); bad, reused or stale proof ("Invalid device proof"); expired, forged or revoked `ca1.` token on any route                                 |
| 403 `forbidden`        | Link by a client account, or a reused code exchange with another key; token or API call for an account that is no longer staff or owner ("A centre account is required", "Device access denied"); any `/sync` route |
| 404 `not_found`        | Token or revoke for an unknown or disconnected device ("Device disconnected")                                                                                                                                       |
| 429                    | OAuth rate limit (`RATE_LIMIT_OAUTH_*`) on `/api/auth/app/*`                                                                                                                                                        |

## Release

Versions live in `apps/app/nsh.json`: `version` is what people see (`CFBundleShortVersionString`,
`versionName`), `build` the build number (`CFBundleVersion`, `versionCode`), which must grow with
every upload to a store. CI passes `--build <run number>`; by hand, raise `build` (or pass
`--build`). The bundle id and Android package is `app.citame`, the deep link scheme `citame`
(`schemes`, the phones' sign-in redirect).

Icons and launch screens come from the brand mark (`apps/web/public/favicon.svg`):
`assets/brand/*.svg` are the sources, the PNGs beside them what `nsh.json` names (`icon` per
platform, an adaptive icon with a monochrome layer on Android, `ios.launchScreen` and
`android.launchScreen` in the theme's light and dark backgrounds). Re-render them after changing
a source (`inkscape --export-type=png -w 1024 -h 1024 icon.svg`, 432 for the adaptive layers, 288
for `launch.png`; `icon.png` must stay opaque for iOS).

### Secrets

None of these are committed; CI keeps them in the `app-release` environment.

| Secret                                               | What                                                                                                                          | Used by                                     |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `CITAME_GOOGLE_SERVICES_JSON`                        | The Firebase project's `google-services.json` for the Android app `app.citame` (its content, or a path when building by hand) | `ext/citame-fcm/scripts/android-libs.ts`    |
| `ANDROID_KEYSTORE_BASE64`                            | The upload keystore (`.jks`), base64                                                                                          | `nsh package --keystore`                    |
| `ANDROID_KEY_ALIAS`                                  | The key's alias in it                                                                                                         | `--key-alias`                               |
| `ANDROID_KEYSTORE_PASSWORD`                          | Its password, given to `nsh` as `NSH_KEYSTORE_PASSWORD`                                                                       | `nsh package`                               |
| `NSH_PLAY_CREDENTIALS`                               | A Google Play service account's JSON key (optional)                                                                           | `nsh publish android`                       |
| Apple distribution identity and provisioning profile | In the Mac's keychain, and a `.mobileprovision` file                                                                          | `nsh package --target ios --sign --profile` |

The API's own push keys (`FCM_SERVICE_ACCOUNT`, `APNS_*`) are server settings:
[Push notifications](push-notifications.md).

### Firebase (Android push)

1. In the Firebase console, add an Android app with the package `app.citame` to the project whose
   service account the API uses (`FCM_SERVICE_ACCOUNT`), and download its `google-services.json`.
2. Before packaging, prepare the Android libraries (needs network, a JDK and the Android SDK's
   `platforms;android-35`):

   ```sh
   cd apps/app
   CITAME_GOOGLE_SERVICES_JSON=~/secrets/google-services.json bun ext/citame-fcm/scripts/android-libs.ts
   ```

   It resolves Firebase Cloud Messaging and its dependencies from Google's Maven repository and
   Maven Central (checked against their SHA-1), compiles the Java messaging service, and writes
   `citame-firebase-config.aar`, the resources Google's Gradle plugin would make from the JSON, all
   into `ext/citame-fcm/android/libs/` (ignored by Git). `ext/citame-fcm/Cargo.toml` lists those
   files; the script rewrites the list when a version changes, and `--check` (CI) fails when the
   list is out of date. Firebase's version is pinned in the script (`ROOTS`).
3. Without `CITAME_GOOGLE_SERVICES_JSON` the configuration library is empty: the package builds,
   Firebase stays off, `Push.available()` is false and the app says notifications are unavailable
   on the device.

While the app is behind, Firebase shows the notices itself (channel `citame_notices`, "Avisos de
citas"); while it is in front, `CitameMessagingService` hands them to `Push` and shows them as its
foreground presentation says. A press opens the appointment either way (`appointmentId` in the
data). Development hosts (`nsh run --target android`) have another package name, so FCM only works
in a package (`nsh package --target android --run`).

### Android: APK and App Bundle

Needs the Android SDK (`ANDROID_HOME`, build tools and `platforms;android-35`), the NDK
(`ANDROID_NDK_HOME`, the app has Rust crates), JDK 17 or newer (`javac --release`; with Java 8 on the
`PATH` packaging fails compiling the libraries' `R` classes, so set `JAVA_HOME` and put its `bin` first) and
`rustup target add aarch64-linux-android armv7-linux-androideabi`.

```sh
cd apps/app
bun ext/citame-fcm/scripts/android-libs.ts           # with CITAME_GOOGLE_SERVICES_JSON for push
nsh package App.tsx --target android --run            # debug-signed APK on a device or emulator

# Release: create the upload keystore once, keep it and its password out of the repository.
keytool -genkeypair -v -keystore citame-upload.jks -alias upload -keyalg RSA -keysize 2048 -validity 10000
NSH_KEYSTORE_PASSWORD=… nsh package App.tsx --target android --format aab \
  --keystore citame-upload.jks --key-alias upload --build 42
NSH_PLAY_CREDENTIALS=~/secrets/play.json nsh publish android .nsh/out/Nileo.aab
```

Without `--keystore` the package is signed with the debug key (fine for testing, refused by Google
Play). Use Play App Signing: the keystore above is the upload key. The **Nileo app** workflow
builds the same signed bundle on demand (`workflow_dispatch` with `android`), from the secrets
above, and keeps it as an artifact. Backups are off (`android.allowBackup: false`): the device's
sign-in stays on the device.

### iOS

Needs a Mac with Xcode, an Apple Developer team, and an App ID `app.citame` with the **Push
Notifications** capability. The `aps-environment` entitlement comes from the provisioning profile
(development profiles grant `development`, App Store ones `production`), so `nsh.json` does not set
it; the API's `APNS_ENVIRONMENT` must match the build (`sandbox` for development builds).

```sh
nsh package App.tsx --target ios-simulator --run
nsh package App.tsx --target ios \
  --sign "Apple Distribution: … (TEAMID)" --profile Citame_AppStore.mobileprovision --build 42
nsh publish ios .nsh/out/Nileo.ipa                    # App Store Connect API key, see nsh docs
```

`nsh-extra`'s push adds the `remote-notification` background mode. The app asks for no other
permission: photos come from the system's picker, which needs no usage description.
`ITSAppUsesNonExemptEncryption` is `false` (HTTPS and the device key only).

### Desktops

`nsh package App.tsx --target macos|windows|linux` (see the nsh packaging docs for signing and
notarization). Desktops sign in through the loopback redirect and register nothing; macOS push
uses APNs like iOS and needs a provisioning profile with the push entitlement (`--profile`).

## Development

```sh
cd apps/app
nsh check                        # types, classes, translations
nsh test                         # headless tests (network and native modules stubbed) + cargo test
nsh test App.test.tsx            # sign-in (phones and desktop loopback), shell robustness
nsh run                          # this desktop
nsh package App.tsx --target android  # APK (see Release: Android libraries, SDK, NDK, signing)
bun scripts/theme.ts             # theme.json from the shared default theme (`--check` in CI)
```

The app reads the salon's address at sign-in. For a local API, `http://localhost:3000` works on a
desktop and `http://10.0.2.2:3000` on the Android emulator; any other address must be HTTPS.

## Verification

- `nsh test` in `apps/app` (headless, mocked network) for every screen.
- API integration tests against real Postgres and Valkey for every new route.
- Android emulator for each phase; iOS needs a Mac (not available on the current build machine).
