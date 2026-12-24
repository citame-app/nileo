<img src="apps/web/public/favicon.svg" width="56" height="56" alt="" />

# Nileo

Source-available booking and salon-management platform (a Booksy alternative): online booking for clients, calendar and CRM for the salon, reminders, and an offline-capable desktop client for the front desk. Self-hosted with Docker.

The project is built in phases. See [docs/PLAN.md](docs/PLAN.md) for scope, architecture, phase status and roadmap, and [docs/adr](docs/adr) for decision records. Running it for a real salon: [docs/self-hosting.md](docs/self-hosting.md) and the [environment reference](docs/env-reference.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md).

[Update Nileo](docs/updates.md) from Desktop or configure owner-managed updates for Docker, Coolify, Dokploy, Portainer, Komodo and Cloudflare Workers.

## License

[Nileo Community License 1.0](LICENSE) permits commercial use only for groups with **less than USD 200,000 in worldwide gross revenue** in their last completed financial year. Every modification, including internal-only work, must be published free of charge under the same license within 30 days or before external distribution or access, whichever comes first.

This is a source-available license with a commercial restriction. The [last MIT revision](https://github.com/citame-app/nileo/tree/73706438c664edb6d9d59d20128287f407f9c2d9) and earlier MIT grants retain their original terms. Separately licensed components keep their own terms.

Build your own booking frontend with [@nileo/booking](packages/booking/README.md), a Lit component and typed client for hosted payments and cash bookings.

Nileo also runs on [Cloudflare Workers with SQLite](docs/cloudflare-workers.md). Each salon has its own Durable Object. Run `bun run cloudflare:check` to build and test locally. For an existing salon, review the [rollout checklist](docs/plan-workers-sqlite.md) and [two-way transfer procedure](apps/worker/src/transfer/README.md) before switching. The Docker quickstart below remains unchanged.

## Deploy Nileo

[![Docker](https://img.shields.io/badge/Download-Docker-2496ED)](https://github.com/citame-app/nileo/actions/workflows/docker.yml)
[![Cloudflare Workers](https://img.shields.io/badge/Deploy-Cloudflare%20Workers-F38020)](https://github.com/citame-app/nileo/actions/workflows/deploy-cloudflare.yml)
[![Coolify](https://img.shields.io/badge/Deploy-Coolify-6B46C1)](https://github.com/citame-app/nileo/actions/workflows/deploy-coolify.yml)
[![Dokploy](https://img.shields.io/badge/Deploy-Dokploy-202020)](https://github.com/citame-app/nileo/actions/workflows/deploy-dokploy.yml)
[![Portainer BE](https://img.shields.io/badge/Deploy-Portainer%20BE-087A95)](https://github.com/citame-app/nileo/actions/workflows/deploy-portainer.yml)
[![Komodo](https://img.shields.io/badge/Deploy-Komodo-336746)](https://github.com/citame-app/nileo/actions/workflows/deploy-komodo.yml)

[First-time setup and platform requirements](docs/deploy-actions.md). These buttons open GitHub Actions. Choose **Run workflow** on `main` after setting up the target. For a fork, use its own Actions tab. [Native app packages](https://github.com/citame-app/nileo/actions/workflows/app.yml) are available separately.

## Quickstart

Requirements: [Bun](https://bun.sh) 1.5.0, Docker with Compose.

```sh
bun install
export BETTER_AUTH_SECRET="$(openssl rand -base64 32)"   # 32+ characters, keep it stable
docker compose up -d --wait postgres valkey
bun run db:migrate                    # schema, exclusion constraint, auth tables
bun run db:seed                       # idempotent sample data (generic placeholders)
OWNER_EMAIL=owner@example.com OWNER_PASSWORD='change-me-please' bun run bootstrap:owner   # idempotent
bun run dev                           # API on http://localhost:3000 and the web app on http://localhost:5173
```

Everything else defaults to the local compose services. Variables can live in a `.env` file (Bun and Compose both read it) or be exported; see the table below.

## Auth quickstart

Sign-up always creates a **client**. Staff accounts are created by the owner. A request that carries a cookie must send an `Origin` matching `BETTER_AUTH_URL` or `TRUSTED_ORIGINS`.

```sh
H=(-H "content-type: application/json" -H "origin: http://localhost:3000")

# Sign up (the response sets the session cookie), then read your profile
curl -si "${H[@]}" -c jar -X POST localhost:3000/api/auth/sign-up/email \
  -d '{"email":"lucia@example.com","name":"Lucia","password":"correct horse battery"}'
curl -s -b jar localhost:3000/me

# Sign in / out
curl -si "${H[@]}" -c jar -X POST localhost:3000/api/auth/sign-in/email \
  -d '{"email":"lucia@example.com","password":"correct horse battery"}'
curl -si "${H[@]}" -b jar -X POST localhost:3000/api/auth/sign-out -d '{}'

# The owner (signed in with their own cookie jar) creates a staff account
curl -s "${H[@]}" -b owner-jar -X POST localhost:3000/admin/staff-accounts \
  -d '{"email":"ana@example.com","name":"Ana","password":"a long enough password"}'
```

Anonymous `POST /appointments` is rejected with `401 unauthorized`: guest booking is out of scope for v1 (see [ADR 0003](docs/adr/0003-auth-rbac-sessions.md)).

## API

| Method       | Path                                                       | Access                                  | Purpose                                                                                                                                                                                                                                                                                                   |
| ------------ | ---------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET          | `/health`                                                  | public                                  | Liveness                                                                                                                                                                                                                                                                                                  |
| GET          | `/salon`                                                   | public                                  | Salon name, timezone and booking window                                                                                                                                                                                                                                                                   |
| GET          | `/services`                                                | public                                  | Active service catalog                                                                                                                                                                                                                                                                                    |
| GET          | `/staff`                                                   | public                                  | Active staff and the services they perform                                                                                                                                                                                                                                                                |
| GET          | `/availability?serviceIds=a,b&staffId=&date=YYYY-MM-DD`    | public                                  | Bookable slots (`staffId` optional)                                                                                                                                                                                                                                                                       |
| GET/POST     | `/api/auth/*`                                              | public, strictly rate limited           | Better Auth: sign-up, sign-in, sign-out, session                                                                                                                                                                                                                                                          |
| GET          | `/api/auth/oauth2/authorize?client_id=sob-app&…`           | signed in (browser)                     | Nileo app sign-in: PKCE S256, scope `app:sign-in`, resource `<BETTER_AUTH_URL>/api/auth/app`, redirect `citame://oauth/callback` or `http://127.0.0.1:<port>/callback`; consent required                                                                                                                 |
| POST         | `/api/auth/app/link`                                       | `sob-app` OAuth bearer (owner, staff)   | Link a device: `{ label, publicKey }` (Ed25519, base64url) returns `{ deviceId }`; one device per code exchange                                                                                                                                                                                           |
| POST         | `/api/auth/app/token`                                      | signed device proof                     | `{ deviceId, issuedAt, nonce, signature }` returns a `ca1.` access token (at most 15 min); each proof is single use                                                                                                                                                                                       |
| POST         | `/api/auth/app/revoke`                                     | signed device proof                     | The device disconnects itself (204)                                                                                                                                                                                                                                                                       |
| GET          | `/me/desktop-devices`                                      | staff, owner                            | Linked Nileo Desktop and Nileo app devices with their `kind`                                                                                                                                                                                                                                            |
| DELETE       | `/me/desktop-devices/:id`                                  | staff, owner                            | Disconnect a device; its tokens stop working at once                                                                                                                                                                                                                                                      |
| GET          | `/me/push-status`                                          | staff, owner                            | Push providers configured on the server: `{ fcm, apns }` (both false: push is off). See [push notifications](docs/push-notifications.md) |
| GET          | `/me/push-devices`                                         | staff, owner                            | `{ devices }` registered for push (the token is never returned) |
| PUT          | `/me/push-devices/:id`                                     | staff, owner                            | Register or refresh a device (`:id` is the app's UUID): `{ platform, provider, token, locale }`; 201 created, 200 updated, re-enables a disabled device; 409 when the provider is not configured |
| DELETE       | `/me/push-devices/:id`                                     | staff, owner                            | Stop pushing to that device (204, idempotent) |
| GET/PUT      | `/me/push-preferences`                                     | staff, owner                            | `{ kinds: { new, rescheduled, cancelled } }`: which inbox notices reach the user's devices (all on by default); PUT accepts any subset |
| GET/PATCH    | `/me`                                                      | signed in                               | Role, linked profile ids and phone / edit your name and phone                                                                                                                                                                                                                                             |
| GET/PATCH    | `/me/notification-preferences`                             | client                                  | Message language and per channel/category switches (SMS is opt-in)                                                                                                                                                                                                                                        |
| GET/POST     | `/notifications/opt-out?token=`                            | public (signed link)                    | GET describes, POST switches email reminders off; accepts RFC 8058 one-click                                                                                                                                                                                                                              |
| GET          | `/admin/notifications/stats`                               | owner                                   | Reminder queue depth per status and worker counters                                                                                                                                                                                                                                                       |
| POST         | `/appointments`                                            | client, staff, owner                    | Book; enforces hours, time off, notice and horizon (409 `slot_unavailable`); 409 `slot_taken` on overlap; `override: true` skips min notice (staff, owner)                                                                                                                                                |
| PATCH        | `/appointments/:id`                                        | the client, the calendar's staff, owner | Reschedule (same rules and notice override as booking, 409 `slot_unavailable`) or set `status`: `cancelled` (client too), `completed` / `no_show` (staff, owner, once started; corrections owner only). Needs the current `version` (409 `version_conflict`); invalid transitions are 409 `invalid_state` |
| GET          | `/appointments?from=&to=&staffId=&status=&page=&pageSize=` | signed in                               | Role-filtered, paged (`status` is comma-separated); returns `page`, `pageSize`, `total`                                                                                                                                                                                                                   |
| GET          | `/appointments/calendar?from=&to=&staffIds=`               | staff (own), owner                      | Day/week calendar in one call: appointments with client and service names, time off, working windows (max 42 days)                                                                                                                                                                                        |
| POST         | `/admin/staff-accounts`                                    | owner                                   | Create a staff login and calendar                                                                                                                                                                                                                                                                         |
| PATCH        | `/admin/users/:id/role`                                    | owner                                   | Change a role; not your own; 409 `has_future_appointments` when demoting staff with upcoming bookings                                                                                                                                                                                                     |
| GET/POST     | `/admin/services`                                          | owner                                   | List all services (inactive too) / create one                                                                                                                                                                                                                                                             |
| PATCH/DELETE | `/admin/services/:id`                                      | owner                                   | Edit (including `active`) / soft-deactivate                                                                                                                                                                                                                                                               |
| PUT          | `/admin/services/:id/staff`                                | owner                                   | Replace who performs the service (`{ staffIds }`)                                                                                                                                                                                                                                                         |
| GET          | `/admin/staff`                                             | staff (self), owner                     | Staff profiles including inactive ones                                                                                                                                                                                                                                                                    |
| PATCH        | `/admin/staff/:id`                                         | owner                                   | Rename, (de)activate; 409 `has_future_appointments` on deactivation                                                                                                                                                                                                                                       |
| GET/PUT      | `/admin/staff/:id/working-hours`                           | read: self, owner; write: owner         | Weekly hours (PUT replaces all); response lists `conflicts` with existing bookings                                                                                                                                                                                                                        |
| GET/POST     | `/admin/staff/:id/time-off`                                | self, owner                             | List / create time off; POST returns overlapping `conflicts`                                                                                                                                                                                                                                              |
| PATCH/DELETE | `/admin/staff/:id/time-off/:timeOffId`                     | self, owner                             | Edit / soft-delete a time-off entry                                                                                                                                                                                                                                                                       |
| GET          | `/admin/clients?search=&sort=&order=&page=&pageSize=`      | staff, owner                            | Paged client directory (name, phone, email search)                                                                                                                                                                                                                                                        |
| GET/PATCH    | `/admin/clients/:id`                                       | staff, owner                            | Profile with appointment history / edit name, phone, notes                                                                                                                                                                                                                                                |
| DELETE       | `/admin/clients/:id`                                       | owner                                   | Soft delete (409 `has_future_appointments` while bookings are upcoming)                                                                                                                                                                                                                                   |
| GET/PATCH    | `/admin/settings`                                          | owner                                   | Salon name, timezone, slot interval, minimum notice, booking window (applies to availability at once)                                                                                                                                                                                                     |
| GET          | `/admin/reports/summary?from=&to=&staffId=`                | owner (all), staff (own numbers)        | Counts by status, revenue, top services, per-day series, per-staff, no-show rate (salon-local dates)                                                                                                                                                                                                      |
| GET          | `/admin/reports/staff-work?from=&to=&staffId=`             | operational reports, own or all calendars | Daily effective shifts, unavailable periods and the next 14 salon-local dates for one professional |
| POST         | `/sync/push`                                               | staff, owner                            | Offline sync: ordered, idempotent batch of mutations (per-mutation `applied` / `rejected(reason)` / `retry`)                                                                                                                                                                                              |
| GET          | `/sync/pull?since=&limit=`                                 | staff, owner                            | Sync: change log after a cursor (role filtered, tombstones, paged)                                                                                                                                                                                                                                        |
| GET          | `/sync/stream`                                             | staff, owner                            | Sync: Server-Sent Events nudge ("pull now"), heartbeat, rate limited                                                                                                                                                                                                                                      |

Errors look like `{ "error": { "code", "message" } }` with codes `validation_error` 400, `unauthorized` 401, `forbidden` 403, `not_found` 404, `slot_taken` / `slot_unavailable` / `version_conflict` / `invalid_state` / `has_future_appointments` 409, `rate_limited` 429 (with `Retry-After`) and `internal_error` 500. The exception is `/api/auth/*`, which keeps Better Auth's own error body. The policy matrix is in [ADR 0003](docs/adr/0003-auth-rbac-sessions.md) and the admin extensions in [ADR 0004](docs/adr/0004-admin-api-and-reporting.md).

## Environment variables

| Variable                                                            | Default                                 | Notes                                                                                                                                                                                                             |
| ------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`                                                | none, **required**                      | 32+ characters, `openssl rand -base64 32`. The API exits at startup without it.                                                                                                                                   |
| `BETTER_AUTH_URL`                                                   | `http://localhost:3000`                 | Public base URL of the API. https makes cookies `Secure` (so does `NODE_ENV=production`).                                                                                                                         |
| `TRUSTED_ORIGINS`                                                   | empty                                   | Comma-separated browser origins allowed to call auth with cookies (the web app).                                                                                                                                  |
| `DATABASE_URL`                                                      | `postgres://sob:sob@localhost:5432/sob` | Postgres.                                                                                                                                                                                                         |
| `VALKEY_URL`                                                        | `redis://localhost:6379`                | Sessions (secondary storage) and rate-limit counters.                                                                                                                                                             |
| `VALKEY_KEY_PREFIX`                                                 | `sob:`                                  | Namespace for every Valkey key.                                                                                                                                                                                   |
| `PORT`                                                              | `3000`                                  |                                                                                                                                                                                                                   |
| `TRUST_PROXY`                                                       | `false`                                 | Read the client IP from the last `X-Forwarded-For` entry. Only behind a proxy you operate.                                                                                                                        |
| `RATE_LIMIT_GLOBAL_MAX`, `..._WINDOW_SECONDS`                       | `300`, `60`                             | Per client, every route except `/health`.                                                                                                                                                                         |
| `RATE_LIMIT_AUTH_MAX`, `..._WINDOW_SECONDS`                         | `10`, `60`                              | Per client, sign-in and sign-up.                                                                                                                                                                                  |
| `SYNC_STREAM_RATE_LIMIT_MAX`, `..._WINDOW_SECONDS`                  | `30`, `60`                              | New `/sync/stream` connections per caller.                                                                                                                                                                        |
| `NOTIFY_WORKER_ENABLED`                                             | `false`                                 | Run the reminder worker inside the API process (or use `bun run worker`). See [docs/notifications.md](docs/notifications.md).                                                                                     |
| `NOTIFY_EMAIL_PROVIDER` / `SMTP_URL` / `RESEND_API_KEY`             | `none` / unset                          | Choose `smtp` with `SMTP_URL`, `resend` with `RESEND_API_KEY` and a verified sender, or `none` to disable server email.                                                                                                                                        |
| `NOTIFY_SMS_PROVIDER` / `TWILIO_*`                                  | `none` / unset                          | `twilio` enables SMS (consent required, see the regulatory notes). Other `NOTIFY_*` keys: [docs/notifications.md](docs/notifications.md).                                                                         |
| `MCP_RESOURCE_URL`                                                  | `<BETTER_AUTH_URL>/mcp`                 | Public URL of the MCP endpoint; it is the OAuth resource and token audience.                                                                                                                                      |
| `OAUTH_ACCESS_TOKEN_TTL_SECONDS`, `OAUTH_REFRESH_TOKEN_TTL_SECONDS` | `900`, `1209600`                        | Access (JWT) and refresh token lifetimes.                                                                                                                                                                         |
| `RATE_LIMIT_OAUTH_MAX`, `..._WINDOW_SECONDS`                        | `60`, `60`                              | Per client: authorize, token, consent, revoke, introspect.                                                                                                                                                        |
| `RATE_LIMIT_OAUTH_REGISTER_MAX`, `..._WINDOW_SECONDS`               | `10`, `60`                              | Per client: anonymous dynamic client registration.                                                                                                                                                                |
| `RATE_LIMIT_MCP_MAX`, `..._WINDOW_SECONDS`                          | `120`, `60`                             | Per client: `/mcp` requests.                                                                                                                                                                                      |
| `OWNER_EMAIL`, `OWNER_PASSWORD`, `OWNER_NAME`                       | none                                    | Only read by `bun run bootstrap:owner`; never logged.                                                                                                                                                             |
| `AUTH_REQUIRE_EMAIL_VERIFICATION`                                   | `true`                                  | Clients confirm their email before signing in. Production refuses to boot with it on and no email provider. `compose.yaml` (development) defaults it to `false`.                                                  |
| `METRICS_TOKEN`                                                     | unset                                   | Bearer token for `/metrics`. Unset: only requests that did not come through the public proxy are answered.                                                                                                        |
| `SHUTDOWN_GRACE_MS`                                                 | `0`                                     | After SIGTERM `/ready` is 503 for this long before the listener closes.                                                                                                                                           |
| `MAINTENANCE_ENABLED`, `MAINTENANCE_INTERVAL_HOURS`                 | `true`, `24`                            | Scheduled housekeeping in the worker. Retention: `SYNC_LOG_RETENTION_DAYS` (30), `REMINDER_RETENTION_DAYS` (90), `DEAD_LETTER_RETENTION_DAYS` (180), `OAUTH_TOKEN_GRACE_DAYS` (7), `OAUTH_IDLE_CLIENT_DAYS` (30). |
| `<NAME>_FILE`                                                       | unset                                   | Read `DATABASE_URL`, `BETTER_AUTH_SECRET`, `SMTP_URL`, `TWILIO_AUTH_TOKEN` or `METRICS_TOKEN` from a file (Docker/Kubernetes secrets).                                                                            |
| `PUBLIC_URL`, `WEB_HSTS` (web server)                               | unset                                   | An https `PUBLIC_URL` (or `WEB_HSTS=true`) makes the web server send HSTS and the CSP add `upgrade-insecure-requests`.                                                                                            |

## MCP server and OAuth 2.1

Integrations without a person behind them (a phone assistant such as Vapi or Grok voice, a website, an automation) use an owner-managed API key against `<origin>/api/integrations/v1` or the same `/mcp`: prices, free times, booking and cancelling under the online booking rules. See [the integration guide](docs/integrations.md).

AI assistants connect to `<origin>/mcp` over stateless Streamable HTTP. The API issues audience-bound OAuth 2.1 tokens through authorization code with mandatory PKCE `S256`, web consent and rotating refresh tokens. Assistants can book appointments and use centre management tools for the calendar, waitlist, clients, team, catalogue, stock, sales, cash, loyalty, notifications and settings. Staff tools require explicit scopes and use the same permissions as the web API. Each user can revoke access under **My account → Profile → Connected apps**. See the [connection guide and tool catalogue](docs/mcp.md) and [OAuth and MCP decisions](docs/adr/0009-oauth-and-mcp.md).

Tests: `apps/api/src/oauth` (flow, PKCE, refresh rotation, CORS, rate limits, audit), `apps/api/src/mcp` (authorization matrix, booking rules, concurrency, token expiry, and an end-to-end test that runs the official MCP TypeScript SDK client against a live server through discovery, registration, PKCE and tool calls) in a dedicated `sob_test_mcp*` database, and `apps/web/e2e/oauth-consent.spec.ts` for the browser leg.

## Offline sync

The desktop client syncs through three endpoints: `POST /sync/push` (idempotent mutation batches, appointments server-authoritative, everything else last-writer-wins), `GET /sync/pull` (cursor-based change log with tombstones) and `GET /sync/stream` (SSE nudges backed by Valkey pub/sub). The change log is written by deferred Postgres triggers in the same transaction as every write, with `seq` drawn at commit under an advisory lock so a cursor can never skip a change. Decisions: [ADR 0007](docs/adr/0007-sync-protocol.md). Wire spec for client authors (JSON examples, error codes, retry and backoff): [docs/sync-protocol.md](docs/sync-protocol.md). Integration tests run against a dedicated `sob_test_sync` database.

## Desktop client

`apps/desktop` is the offline-first front-desk client: a Rust workspace with a GUI-free core (SQLite replica, outbox, sync engine, SSE nudges with a polling fallback, auth) and a GPUI app (day/week calendar, light/dark themes, native text selection and IME, create, move, cancel and record completed/no-show while offline, pending-sync badges, an online or offline indicator and a conflict review dialog). It signs in with the Better Auth session that the API supports today, behind a trait so the OAuth 2.1 + PKCE flow (server side done in Phase 6, [ADR 0009](docs/adr/0009-oauth-and-mcp.md)) can replace it once `/sync/*` accepts bearer tokens. Build, run and test instructions (including the headless sync tests against the real API): [apps/desktop/README.md](apps/desktop/README.md). Decisions: [ADR 0008](docs/adr/0008-desktop-client.md).

## Web app

`apps/web` is a TanStack Start (SSR) app: the public booking flow (services, professional, date and time, sign in or up inline, confirmation with an .ics download), sign in and sign up, the client account (upcoming and past appointments, optimistic cancel, reschedule, profile) and the staff and owner dashboard under `/admin` (today, calendar with drag and keyboard rescheduling, clients, services, team hours and time off, reports with CSV export, settings), role-based navigation, responsive from 360px. English and Spanish (es-ES), light and dark. Decisions: [ADR 0005](docs/adr/0005-web-app.md) (app, design system) and [ADR 0006](docs/adr/0006-admin-dashboard.md) (dashboard).

The browser only talks to the web origin; the web server proxies `/api/*` to the API (`/api/auth/*` unchanged, `/api/<path>` becomes `/<path>`), so cookies are first-party and there is no CORS.

```sh
bun run --cwd apps/web build
# API in production mode, trusting the web server as its single proxy:
NODE_ENV=production TRUST_PROXY=true TRUSTED_ORIGINS=http://localhost:4173 bun apps/api/src/index.ts &
API_INTERNAL_URL=http://localhost:3000 PORT=4173 bun apps/web/server.ts   # http://localhost:4173, /healthz
```

| Variable (web)     | Default                 | Notes                                                                                       |
| ------------------ | ----------------------- | ------------------------------------------------------------------------------------------- |
| `API_INTERNAL_URL` | `http://localhost:3000` | Where the web server reaches the API (also used for SSR). Read at runtime.                  |
| `PORT`, `HOST`     | `4173`, `0.0.0.0`       |                                                                                             |
| `WEB_TRUST_PROXY`  | `false`                 | Only behind an edge proxy you operate: take the visitor address from its `X-Forwarded-For`. |

### End-to-end tests

The suite books real appointments, so run it against a fresh database (a database saturated by many runs offers no free slots; the admin specs randomize dates to tolerate a few reruns, and the report fixture is a fixed past Tuesday created once). The admin specs also create a staff account (`e2e-staff@example.com`) through the owner API, so set `E2E_OWNER_EMAIL` and `E2E_OWNER_PASSWORD` to match the bootstrapped owner. Playwright runs against the real stack at a mobile and a desktop viewport (booking flow, slot race, cancel and reschedule, auth errors, i18n, dark mode, axe, keyboard-only). Start Postgres and Valkey, migrate, seed, bootstrap an owner, start the API and the web server as above (raise `RATE_LIMIT_AUTH_MAX` and `RATE_LIMIT_GLOBAL_MAX` for the run), then:

```sh
cd apps/web && bunx playwright install chromium
E2E_OWNER_EMAIL=... E2E_OWNER_PASSWORD=... bun run e2e
```

The e2e suite follows the real confirmation, reset and invitation links, so it needs a mail sink and an API that sends to it: `docker compose --profile mail up -d mailpit`, then start the API with `BETTER_AUTH_URL=http://localhost:4173 NOTIFY_EMAIL_PROVIDER=smtp SMTP_URL=smtp://localhost:1025` (see `.github/workflows/ci.yml` for the full command lines). The owner helper defaults to `correct horse battery staple`. `E2E_MAILPIT_URL` overrides the inbox API (default `http://localhost:8025`).

For the isolated financial and checkout suites, start local Postgres and Valkey, build the web app and run the suites one at a time. Playwright starts the API and web on loopback ports 4300 and 4273 and uses the seeded owner from `sob_test_recurring_browser`. `E2E_BASE_URL`, `E2E_OWNER_EMAIL` and `E2E_OWNER_PASSWORD` apply only to runs against a separately started stack. CI runs checkout and center management with the isolated fixture because both expect the same seeded EUR catalogue.

```sh
bun run --cwd apps/web build
E2E_FINANCIAL_FIXTURE=true bun run --cwd apps/web e2e
E2E_POS_FIXTURE=true bun run --cwd apps/web e2e
```

### Account security, observability and operations

Email verification, password reset (rate limited, no user enumeration) and staff invitations are on by default and use an encrypted, durable Postgres outbox; `/health`, `/ready` and `/metrics`, JSON logs with request ids, security headers and a nonce-based CSP are built in. Load tests live in [k6/](k6/README.md), with measured results in [docs/performance.md](docs/performance.md). Backups, upgrades, rollback, secrets rotation and housekeeping are in [docs/operations.md](docs/operations.md); the decisions are in [ADR 0011](docs/adr/0011-production-hardening.md).

### Notifications and reminders

Confirmation, reminder (24 h and 2 h by default, owner-configurable), reschedule and cancellation messages by email and optionally SMS, in English or Spanish (es-ES) with the time in the salon timezone, an `.ics` entry on confirmations, and a login-free unsubscribe link on reminders. Scheduling is written in the same transaction as the appointment change (REST, desktop sync, MCP); a Postgres-backed worker (`SKIP LOCKED` claims, retries with backoff, dead letter, graceful shutdown) delivers them. Off by default: nothing is sent until you set a provider and enable the worker. Local mail catcher: `docker compose --profile mail up -d mailpit`. Operator guide and SMS regulatory notes: [docs/notifications.md](docs/notifications.md). Decisions and delivery guarantees: [ADR 0010](docs/adr/0010-notifications-and-reminders.md). Integration tests use `sob_test_notify*` databases and an in-memory fake provider (plus a real local SMTP server for the adapter); no real message is ever sent.

## Release preparation

`bun run release:check` validates every package version, the Rust workspace version and the matching changelog section, then writes local metadata and notes to `.release/`. No remote or domain is needed. The tag workflow runs the full reusable CI suite on that exact tag, requires the Linux desktop archive, then publishes container images and release assets. Nothing is published by the local command. See [docs/release.md](docs/release.md).

## Docker

```sh
export BETTER_AUTH_SECRET="$(openssl rand -base64 32)"
docker compose up -d --wait postgres valkey
bun run db:migrate                                   # or: docker compose run --rm api bun packages/db/src/scripts/migrate.ts
docker compose up -d --build --wait api web
curl localhost:3000/health     # API (loopback only)
curl localhost:4173/healthz    # web: open http://localhost:4173
```

`BETTER_AUTH_SECRET` is deliberately not marked required in `compose.yaml` (Compose would then demand it even for `up postgres valkey`); the API validates it at startup and exits with a clear error. With `NODE_ENV=production` cookies are `Secure`, so browsers need https: terminate TLS in your proxy and set `BETTER_AUTH_URL` and `TRUST_PROXY=true`.

### Production

`compose.prod.yaml` is the hardened stack (no database ports, read-only containers, resource limits, one-shot migrations, a separate worker, optional automatic HTTPS with Caddy):

Copy [`.env.example`](.env.example) to `.env`, run `chmod 600 .env` and fill the required secrets, public origin and SMTP settings. The environment reference describes every option. Alternatively, export the required values:

```sh
export POSTGRES_PASSWORD="$(openssl rand -hex 32)" BETTER_AUTH_SECRET="$(openssl rand -base64 32)" \
       PUBLIC_URL=https://salon.example SMTP_URL=smtps://user:pass@smtp.example:465
docker compose -f compose.prod.yaml up -d --build --wait
OWNER_EMAIL=you@salon.example OWNER_PASSWORD='a long passphrase' \
  docker compose -f compose.prod.yaml --profile setup run --rm bootstrap-owner
SITE_ADDRESS=salon.example docker compose -f compose.prod.yaml --profile tls up -d --wait --wait-timeout 90   # optional HTTPS
```

See [docs/operations.md](docs/operations.md).

## Native executables

With Bun 1.5.0, run `bun run build:aot` from the repository root. This produces
`.release/aot/nileo-api` and `.release/aot/nileo-worker` for the current host.
Both include the migration files used to verify the database. Run migrations
separately before starting either executable. Pass configuration through the
environment. The binaries use experimental AOT compilation with `--trim`.
The Docker deployment keeps the standard runtime until the compiled services
have been tested with each production integration and its native libraries.

## Common commands

```sh
bun check           # typecheck + lint (format included) across workspaces, via Turborepo
bun run typecheck   # tsc across workspaces
bun run lint        # Bun lint and formatting checks
bun fmt             # Format workspace source files with Bun
bun run test        # bun test; integration tests need the compose postgres and valkey
bun run db:generate # drizzle-kit: generate a migration from schema changes
bun run bootstrap:owner   # idempotent first owner from OWNER_EMAIL / OWNER_PASSWORD
bun run maintenance       # one-shot housekeeping (the worker also runs it daily)
bun run backup            # pg_dump to backups/ with a checksum (scripts/restore.sh restores it)
bun run test:scripts      # deployment-script regressions and backup/restore against compose Postgres
bun run k6:availability   # also k6:contention, k6:mixed (see k6/README.md)
docker compose up -d --build   # full stack (postgres, valkey, api, web)
```

Integration tests create their own `sob_test_*` databases on the server in `DATABASE_URL` and use unique `sob-test:*` key prefixes on the Valkey in `VALKEY_URL`. Both fail loudly, with a hint, if the service is unreachable.

## Layout

- `apps/api`: Hono API on Bun (`src/modules/*`: services, staff, availability, appointments, clients, reports, admin, me; `src/auth`: Better Auth, principal, policy, accounts)
- `apps/worker` runs the web and API together on Cloudflare. It includes the SQLite schema, job scheduler, migration tools and [operator guide](docs/cloudflare-workers.md).
- `apps/web`: TanStack Start web app (`src/routes`, `src/features/{booking,account,auth,admin}`, `src/components/ui`, `src/i18n`, `src/server` BFF proxy and web server, `e2e`)
- `apps/desktop`: Rust workspace, not part of the Bun workspaces or Turborepo (`crates/core` store, outbox, sync, auth; `crates/app` GPUI shell)
- `packages/contracts`: shared Zod schemas and the error shape
- `packages/api-client`: the typed API client (`createApiClient`, `createEndpoints`, `ApiError`) shared by the web and the app; cookie or bearer authentication, no DOM or Node APIs
- `packages/db`: Drizzle schema (domain, Better Auth tables, audit log), migrations (including the hand-written exclusion constraint), seed
- `packages/config`: shared TypeScript config
