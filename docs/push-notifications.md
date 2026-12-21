# Push notifications (Nileo app)

The Nileo app ([ADR 0033](adr/0033-native-shell-app.md)) can show the staff inbox notices (new, rescheduled and cancelled appointments) as push notifications on staff and owner devices. Push is optional: with no provider configured it is off and the in-app inbox (`/admin/notifications/inbox`) is the only channel. Client accounts never register devices.

## Providers

| Provider | Reaches | Configure |
| --- | --- | --- |
| Firebase Cloud Messaging (HTTP v1) | Android; iOS and macOS when the app uses Firebase there | `FCM_SERVICE_ACCOUNT` |
| APNs (direct, HTTP/2, token auth) | iOS and macOS | `APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID` (`APNS_BUNDLE_ID`, `APNS_ENVIRONMENT`) |

Both can be set at once: each device says which provider its token belongs to. Every variable is listed in the [environment reference](env-reference.md). The API validates the keys at start-up (format and key type, no network request) and refuses to boot with a broken one.

### Firebase service account

1. In the [Firebase console](https://console.firebase.google.com), open (or create) the project of the app and add the Android app (and the iOS app, if iOS tokens come from Firebase).
2. For iOS through Firebase, upload the APNs authentication key (`.p8`) under **Project settings → Cloud Messaging → Apple app configuration**.
3. **Project settings → Service accounts → Generate new private key** downloads a JSON file. Keep it secret: it can send pushes to every install of the app.
4. Set `FCM_SERVICE_ACCOUNT` to the file's content or to its path, or mount it as a secret and set `FCM_SERVICE_ACCOUNT_FILE=/run/secrets/...`.

The API signs a short JWT with the account's key (`jose`, RS256), exchanges it for an OAuth access token (scope `firebase.messaging`) and caches the token until a minute before it expires.

### APNs key

1. In [Apple Developer → Certificates, Identifiers & Profiles → Keys](https://developer.apple.com/account/resources/authkeys/list), create a key with **Apple Push Notifications service** enabled and download the `.p8` file (it can be downloaded only once).
2. Set `APNS_KEY` to the PEM content or a path (or `APNS_KEY_FILE`), `APNS_KEY_ID` to the key id (10 characters), `APNS_TEAM_ID` to the team id.
3. `APNS_BUNDLE_ID` is the app's bundle identifier (default `app.citame`). `APNS_ENVIRONMENT=sandbox` sends to `api.sandbox.push.apple.com` for development builds; production builds need `production` (the default).

The provider token (ES256) is renewed every 40 minutes; the HTTP/2 connection to Apple is kept open between sends.

### Docker Compose

`compose.prod.yaml` does not pass these variables by default. Add them to the `api` environment block (`&api-env`, shared with the `worker`) and mount the files as secrets, for example `FCM_SERVICE_ACCOUNT_FILE: /run/secrets/firebase` with a `secrets:` entry. The worker process sends the pushes; the API process only needs them to answer `GET /me/push-status` and to accept registrations.

## What the app does

All routes require a staff or owner session or a `sob-app` device token; clients get `403 forbidden`.

1. `GET /me/push-status` returns `{ "fcm": true, "apns": false }`. Both false: do not ask for notification permission.
2. After the OS gives a token, `PUT /me/push-devices/<uuid>` with `{ "platform": "android", "provider": "fcm", "token": "...", "locale": "es-ES", "appDeviceId": "<deviceId from /api/auth/app/link>" }`. The id is a UUID the app generates once per install and keeps. Call it again whenever the token or the language changes (and on start, to refresh `lastSeenAt`). Tokens are checked strictly: FCM tokens are 64 to 4096 characters of `A-Z a-z 0-9 _ - :`; APNs tokens are 64 to 200 hexadecimal characters. `apns` only for `ios`/`macos`, `fcm` for `android`/`ios`/`macos`. A provider the server lacks answers `409 invalid_state`.
3. On sign-out, `DELETE /me/push-devices/<uuid>`.
4. `GET/PUT /me/push-preferences` with `{ "kinds": { "new": true, "rescheduled": true, "cancelled": false } }` chooses which notices reach the user's devices (all on by default).

## What is sent

Recipients are the accounts whose inbox shows the notice: owners, staff whose access preset sees every calendar (manager, receptionist) and the professional of the appointment. The person who made the change is not notified of it. Only active devices (not disabled by the provider, not linked to a revoked app device) with that kind switched on receive it.

The text is the inbox entry in the device's language (`en` or `es-ES`):

- Title: `You have a new appointment!` / `Appointment rescheduled` / `Appointment cancelled` (`¡Tienes una cita nueva!` / `Cita cambiada de hora` / `Cita cancelada`).
- Body: `Mon, Mar 9, 09:00 AM · Lucia Pérez · Haircut, Color` (date and time in the centre's timezone, client name, services).

The `data` map carries ids only (all strings):

```json
{
  "type": "calendar_notice",
  "kind": "new",
  "noticeId": "0193…",
  "appointmentId": "0193…"
}
```

`kind` is `new`, `rescheduled` or `cancelled`; `noticeId` is the inbox entry id (`/admin/notifications/inbox`), `appointmentId` the appointment to open.

- **FCM, Android:** `message.android.notification` holds `title`, `body`, `tag` (the notice id, so a repeated delivery replaces the first) and `sound`, with `android.priority: HIGH`; `message.data` as above. There is no top-level `notification`.
- **FCM, iOS/macOS:** `message.apns.payload.aps.alert` holds `title` and `body`, `aps.thread-id` is `calendar-notice-<kind>`; headers `apns-collapse-id` (notice id), `apns-push-type: alert`, `apns-priority: 10`; `message.data` as above.
- **APNs direct:** `POST /3/device/<token>` with the same `aps` (alert, `sound`, `thread-id`) and the `data` keys at the top level of the payload; headers `apns-topic` (bundle id), `apns-push-type: alert`, `apns-priority: 10`, `apns-collapse-id` (notice id), `apns-expiration` (24 hours).

Notifications are grouped per kind (`thread-id`) and collapsed per notice (a retry never shows twice). They are not collapsed per kind, which would drop earlier notices of a phone that was offline.

## Delivery

The `push_job` table is the outbox and queue, as for reminders ([ADR 0010](adr/0010-notifications-and-reminders.md)): rows are inserted in the transaction that records the inbox notice, one per device and notice (unique), and the notification worker (`NOTIFY_WORKER_ENABLED` or `bun run worker`) claims them with `FOR UPDATE SKIP LOCKED` and a lease. When sending it reads the current state again and skips (with the reason in `last_error`) a removed or disabled device, a revoked app device, a kind switched off, an account that lost access to the calendar, a deleted appointment, or a provider that is not configured (`provider_disabled`).

- An invalid token (FCM `UNREGISTERED`, `INVALID_ARGUMENT`, `SENDER_ID_MISMATCH`; APNs 410, 400 `BadDeviceToken` or `DeviceTokenNotForTopic`) disables the device (`disabled_at`, `disabled_reason`) and fails the job. Registering the device again re-enables it.
- Throttling, 5xx and network errors are retried with the reminder backoff (`NOTIFY_BACKOFF_*`) up to `NOTIFY_MAX_ATTEMPTS`; other errors fail at once. Stored errors are short codes, never provider bodies.
- Sending is at least once: in the crash window after the provider accepted a push, it can arrive twice; the collapse id makes the device show it once.
- `GET /admin/notifications/stats` (owner) includes `push.providers`, `push.queue` (jobs per status and `active_devices`) and this process's `push.worker` counters. Log lines carry job, device and notice ids only.

## Privacy

Tokens are stored only to send, never returned by the API or logged. The payload holds the text shown on the lock screen (client name, services and time, as in the inbox) and ids; no contact details, notes or prices. Owners who prefer nothing personal on lock screens can switch kinds off per account; a per-account "hide details" option is not implemented.
