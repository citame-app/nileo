# Environment reference

This reference covers the API, web, Compose, [Cloudflare Workers](#cloudflare-workers-appsworker), scripts and desktop client. If you add one, add it here ([CONTRIBUTING](../CONTRIBUTING.md)). Copy [`.env.example`](../.env.example) to `.env`, restrict its permissions (`chmod 600 .env`) and fill the required values, or use the minimal block below.

Durations are seconds unless the name says otherwise. Booleans accept `true`/`false` (also `1`/`0`, `yes`/`no`). The API validates everything at start-up and exits with all problems listed.

## Minimal production `.env`

For `compose.prod.yaml` (Compose reads `.env` next to it; keep the file out of git, it is ignored):

```sh
POSTGRES_PASSWORD=<openssl rand -hex 32>
BETTER_AUTH_SECRET=<openssl rand -base64 32>
PUBLIC_URL=https://salon.example
SMTP_URL=smtps://user:password@smtp.example:465
NOTIFY_EMAIL_FROM=Nileo <no-reply@salon.example>
# HTTPS through the bundled Caddy (docker compose --profile tls):
SITE_ADDRESS=salon.example
```

## API and worker (`apps/api`)

| Variable                                                 | Default                                  | Notes                                                                                                                                                                            |
| -------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                               | unset                                    | `production` makes cookies `Secure` and enables the "no verification without email" boot check. Set by the production images.                                                    |
| `PORT`                                                   | `3000`                                   | API listen port.                                                                                                                                                                 |
| `DATABASE_URL`                                           | `postgres://sob:sob@localhost:5432/sob`  | Postgres. Secret (`DATABASE_URL_FILE` supported).                                                                                                                                |
| `VALKEY_URL`                                             | `redis://localhost:6379`                 | Sessions, rate limits, SSE fan-out.                                                                                                                                              |
| `VALKEY_KEY_PREFIX`                                      | `sob:`                                   | Namespace for every Valkey key.                                                                                                                                                  |
| `SYNC_REPLICA_GENERATION`                                | `initial`                                | Desktop sync history. Use the same value across API replicas and set a new value when activating a restored database. |
| `BETTER_AUTH_SECRET`                                     | none, **required**                       | 32+ characters. Signs sessions and opt-out links, encrypts OAuth signing keys. Secret (`_FILE` supported). Rotation effects: [operations](operations.md#6-secrets-rotation).     |
| `BETTER_AUTH_URL`                                        | `http://localhost:3000`                  | Public base URL. In the production compose it is `PUBLIC_URL` (the web origin). https makes cookies `Secure`.                                                                    |
| `TRUSTED_ORIGINS`                                        | empty                                    | Comma-separated browser origins allowed to send cookies (the web app origin).                                                                                                    |
| `NILEO_BOOKING_ORIGINS` | empty | Default HTTPS origins for the [booking components](../packages/booking/README.md), comma-separated. Empty disables the embedded API unless overridden in Settings → Integrations. |
| `NILEO_DISABLE_PUBLIC_SIGNUP` | `false` | Prevent new public accounts through password or email code sign-up. Existing accounts can still sign in. |
| `AUTH_REQUIRE_EMAIL_VERIFICATION`                        | `true` (compose.yaml dev: `false`)       | Clients confirm their email before signing in. Production refuses to boot with it on and `NOTIFY_EMAIL_PROVIDER=none`.                                                           |
| `TRUST_PROXY`                                            | `false`                                  | Take the client IP from the last `X-Forwarded-For` entry. `true` only behind a proxy you operate.                                                                                |
| `HTTP_IDLE_TIMEOUT_SECONDS`                              | `30`                                     | Idle connection timeout (0 disables, max 255). `/sync/stream` is exempt: its 15 s heartbeat is longer than Bun's 10 s default.                                                   |
| `HTTP_MAX_BODY_BYTES`                                    | `1048576`                                | Largest request body; bigger ones are answered `413` before the app sees them.                                                                                                   |
| `DB_POOL_MAX`                                            | `10`                                     | Postgres pool size per process (API and worker each).                                                                                                                            |
| `DB_STATEMENT_TIMEOUT_MS`                                | `10000`                                  | Server-side cap per statement; `0` disables. Migrations, the seed script and `bun run maintenance` run without it.                                                               |
| `DB_LOCK_TIMEOUT_MS`                                     | `5000`                                   | How long a statement waits for a lock; `0` disables.                                                                                                                             |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`                      | `30000`                                  | Ends sessions idle inside an open transaction; `0` disables.                                                                                                                     |
| `METRICS_TOKEN`                                          | unset                                    | Bearer token for `/metrics`, 16+ characters. Unset: only requests that did not come through the public proxy are answered. Secret (`_FILE` supported).                           |
| `SHUTDOWN_GRACE_MS`                                      | `0` (compose: `5000`)                    | `/ready` is 503 for this long after SIGTERM before the listener closes.                                                                                                          |
| `LOG_LEVEL`                                              | info                                     | `silent` mutes the JSON logger (used by tests).                                                                                                                                  |
| `RATE_LIMIT_GLOBAL_MAX` / `_WINDOW_SECONDS`             | `300` / `60`                              | Per client outside operational probes and the dedicated sync pull limits.                                                                                                |
| `RATE_LIMIT_AUTH_MAX` / `_WINDOW_SECONDS`                | `10` / `60`                              | Per client, sign-in, sign-up and account-email endpoints.                                                                                                                        |
| `SYNC_PULL_RATE_LIMIT_NETWORK_MAX`                      | `1200`                                    | Sync pull requests per network address, including unauthenticated requests.                                                                                              |
| `SYNC_PULL_RATE_LIMIT_ACCOUNT_MAX`                      | `150`                                     | Sync pull requests per verified owner or staff account across devices and addresses.                                                                                     |
| `SYNC_PULL_RATE_LIMIT_WINDOW_SECONDS`                   | `60`                                      | Window shared by the two sync pull limits.                                                                                                                               |
| `SYNC_STREAM_RATE_LIMIT_MAX` / `_WINDOW_SECONDS`         | `30` / `60`                              | New `/sync/stream` connections per caller.                                                                                                                                       |
| `RATE_LIMIT_OAUTH_MAX` / `_WINDOW_SECONDS`               | `60` / `60`                              | Authorize, token, consent, revoke, introspect.                                                                                                                                   |
| `RATE_LIMIT_OAUTH_REGISTER_MAX` / `_WINDOW_SECONDS`      | `10` / `60`                              | Anonymous dynamic client registration.                                                                                                                                           |
| `RATE_LIMIT_MCP_MAX` / `_WINDOW_SECONDS`                 | `120` / `60`                             | `/mcp` requests.                                                                                                                                                                 |
| `MCP_RESOURCE_URL`                                       | `<BETTER_AUTH_URL>/mcp`                  | Public URL of the MCP endpoint; the OAuth resource and token audience.                                                                                                           |
| `MCP_ALLOWED_ORIGINS`                                    | empty                                  | Additional exact browser origins for `/mcp`, comma-separated. The auth and resource origins are included automatically.                                                           |
| `OAUTH_ACCESS_TOKEN_TTL_SECONDS`                         | `900`                                    | JWT access token lifetime.                                                                                                                                                       |
| `OAUTH_REFRESH_TOKEN_TTL_SECONDS`                        | `1209600`                                | Refresh token lifetime (rotated on use).                                                                                                                                         |
| `NOTIFY_WORKER_ENABLED`                                  | `false`                                  | Run the reminder worker inside the API process. The production compose runs a separate `worker` service and sets this to `false` on the API.                                     |
| `NOTIFY_EXTERNAL_WORKER_ENABLED` | `false` (prod compose: `true`) | Declare a separate worker for campaign scheduling. The API still does not start an embedded worker. |
| `META_WHATSAPP_APP_ID`, `META_WHATSAPP_CONFIG_ID` | unset | Public Meta app and Embedded Signup configuration IDs. |
| `META_WHATSAPP_APP_SECRET`, `META_WHATSAPP_VERIFY_TOKEN` | unset | Backend-only credentials for token exchange and webhook verification. Both support a `_FILE` variable pointing to a secret mounted in the API and worker containers. |
| `META_WHATSAPP_GRAPH_VERSION` | `v27.0` | Graph API version for WhatsApp. See [WhatsApp Business](whatsapp-business.md) for configuration. |
| `NOTIFY_EMAIL_PROVIDER`                                  | `none` (prod compose: `smtp`)            | `none`, `smtp` or `resend`.                                                                                                                                                                |
| `RESEND_API_KEY`                                        | unset                                    | Secret for `NOTIFY_EMAIL_PROVIDER=resend`. Set `NOTIFY_EMAIL_FROM` to a verified sender. Supports `RESEND_API_KEY_FILE`. |
| `SMTP_URL`                                               | unset                                    | `smtp://user:pass@host:587` or `smtps://...:465`. Required for `smtp`. Secret (`_FILE` supported).                                                                               |
| `NOTIFY_EMAIL_FROM`                                      | `Nileo <no-reply@localhost>` | Sender. Use a domain you control (SPF, DKIM, DMARC).                                                                                                                             |
| `NOTIFY_SMS_PROVIDER`                                    | `none`                                   | `none` or `twilio`. Read the regulatory notes in [notifications](notifications.md).                                                                                              |
| `NOTIFY_CAMPAIGN_TEST_SMS_TO`                            | unset                                    | Centre-controlled E.164 number for owner-only campaign SMS tests. The reviews show the last four digits. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | unset                                    | All three required for `twilio`. `TWILIO_AUTH_TOKEN` is a secret (`_FILE` supported).                                                                                            |
| `NOTIFY_DEFAULT_LOCALE`                                  | `es-ES`                                  | `en` or `es-ES` (the former `es-AR` is still accepted), for clients without a stored preference.                                                                                                                        |
| `NOTIFY_PUBLIC_URL`                                      | `BETTER_AUTH_URL`                        | Origin used in emailed links.                                                                                                                                                    |
| `FCM_SERVICE_ACCOUNT`                                    | unset                                    | Push to the Nileo app through Firebase Cloud Messaging (Android, and iOS through Firebase). The Firebase service account JSON, inline or as a path to the file. Secret (`FCM_SERVICE_ACCOUNT_FILE` supported). Validated at start-up. See [push notifications](push-notifications.md). |
| `APNS_KEY`                                               | unset                                    | Push straight to APNs (iOS, macOS): the `.p8` token signing key, PEM inline or a path. Secret (`APNS_KEY_FILE` supported). Set together with `APNS_KEY_ID` and `APNS_TEAM_ID`. |
| `APNS_KEY_ID`, `APNS_TEAM_ID`                            | unset                                    | The key's 10-character id and the Apple developer team id. |
| `APNS_BUNDLE_ID`                                         | `app.citame`                             | The app's bundle identifier (the `apns-topic`). |
| `APNS_ENVIRONMENT`                                       | `production`                             | `production` (`api.push.apple.com`) or `sandbox` (`api.sandbox.push.apple.com`, development builds). |
| `NOTIFY_POLL_INTERVAL_MS`                                | `5000`                                   | Worker idle poll interval (milliseconds).                                                                                                                                        |
| `NOTIFY_BATCH_SIZE`                                      | `10`                                     | Jobs claimed per poll.                                                                                                                                                           |
| `NOTIFY_VISIBILITY_TIMEOUT_SECONDS`                      | `120`                                    | How long a claimed job is invisible to other workers before retry.                                                                                                               |
| `NOTIFY_MAX_ATTEMPTS`                                    | `5`                                      | Attempts before dead letter.                                                                                                                                                     |
| `NOTIFY_BACKOFF_BASE_SECONDS` / `_MAX_SECONDS`           | `30` / `3600`                            | Retry backoff.                                                                                                                                                                   |
| `WORKER_HEALTH_PORT`                                     | Unset (production Compose: `3001`)        | Optional standalone worker health listener on `127.0.0.1`. `GET /ready` returns 204 once started with PostgreSQL queue access, or 503 when that check fails.                           |
| `MAINTENANCE_ENABLED`                                    | `true`                                   | Scheduled housekeeping in the worker.                                                                                                                                            |
| `MAINTENANCE_INTERVAL_HOURS`                             | `24`                                     |                                                                                                                                                                                  |
| `SYNC_LOG_RETENTION_DAYS`                                | `30`                                     | Superseded sync rows (tombstones are never purged).                                                                                                                              |
| `REMINDER_RETENTION_DAYS`                                | `90`                                     | Sent, skipped and cancelled reminders.                                                                                                                                           |
| `DEAD_LETTER_RETENTION_DAYS`                             | `180`                                    |                                                                                                                                                                                  |
| `OAUTH_TOKEN_GRACE_DAYS`                                 | `7`                                      | Days after expiry before an OAuth token row is removed.                                                                                                                          |
| `OAUTH_IDLE_CLIENT_DAYS`                                 | `30`                                     | Idle dynamically registered OAuth clients.                                                                                                                                       |
| `<NAME>_FILE`                                            | unset                                    | For `DATABASE_URL`, `BETTER_AUTH_SECRET`, `SMTP_URL`, `RESEND_API_KEY`, `TWILIO_AUTH_TOKEN`, `METRICS_TOKEN`: path of a file with the value (Docker or Kubernetes secrets). A plain variable wins. |
| `OWNER_EMAIL`, `OWNER_PASSWORD`, `OWNER_NAME`            | unset                                    | Read only by `bun run bootstrap:owner` (idempotent). Never logged.                                                                                                               |

## Cloudflare Workers (`apps/worker`)

Use the [operator guide](cloudflare-workers.md) and [example manifest](../apps/worker/examples/centres.json) for this target. `config:pack` converts the private manifest into a JSON object of string values for Wrangler. Keep both files outside the repository. The Worker reads bindings directly. The Compose `.env`, file secrets, database URLs and Valkey settings belong to the Bun deployment.

| Binding or setting | Use |
| --- | --- |
| `NILEO_CENTRES` | JSON list of unique `id`, exact `origin`, `mode` (`active` or `maintenance`) and sync `generation`. The stable ID selects a SQLite object. Use a fresh generation for a restored history. |
| `CENTRE_<ID>` | One secret per uppercase ID. JSON object of string settings, including a distinct `BETTER_AUTH_SECRET` and the [supported API options](../apps/worker/src/centres.ts). The Worker derives public URLs and trusted origins from the manifest, disables private payment hooks and enables the alarm scheduler. |
| `OWNER_EMAIL`, `OWNER_PASSWORD`, `OWNER_NAME`, `SALON_NAME`, `SALON_TIMEZONE` | Optional bootstrap settings inside each centre. Supply email and password for a new owner. Remove bootstrap credentials after first sign-in. Import an existing salon in maintenance before allowing the first active request. |
| `NOTIFY_EMAIL_PROVIDER`, `RESEND_API_KEY`, `NOTIFY_EMAIL_FROM` | Centre settings for server mail over HTTPS. Use `resend` with a verified sender. `none` requires explicitly disabling email verification. SMTP and Gmail overrides must be changed before import. |
| `TRANSFER_TOKEN`, `METRICS_TOKEN` | Separate centre secrets. Transfer requires at least 32 non-whitespace characters in maintenance. Optional metrics require at least 16. The endpoints are `/_nileo/transfer` and `/_nileo/metrics`. |
| `SALONS`, `ASSETS`, `IMAGES` | Wrangler bindings for the SQLite Durable Object namespace, the compiled web assets and image transforms. Preserve the namespace when changing code. |
| `FISCAL_SIGNING_<ID>`, `AEAT_<ID>`, `SPFE_<ID>` | Separate certificate and RSA key in one PEM secret for local signing, or an mTLS binding for VeriFactu. SPFE uses a dedicated preproduction mTLS binding. See the [deployment checks](cloudflare-workers.md#operación-y-límites). |

The build sets `VITE_NILEO_SYNC=websocket` for the Worker web client. The default Bun web client uses SSE. `NILEO_SCHEMA_DATABASE_URL` is a disposable migrated PostgreSQL 18 database for generating or checking the SQLite schema during development.

The [operator CLI](../apps/worker/src/transfer/README.md) reads `NILEO_TRANSFER_KEY` (32 random bytes in standard Base64), `NILEO_TRANSFER_SALON_ID` and `NILEO_TRANSFER_GENERATION`. Set `NILEO_TRANSFER_URL` and `NILEO_TRANSFER_TOKEN` for a Worker endpoint, `NILEO_TRANSFER_POSTGRES_URL` for a PostgreSQL endpoint or `NILEO_TRANSFER_SQLITE` for a local rehearsal file. Keep the archive key separate from the server and its transfer credential.

## Web server (`apps/web/server.ts`)

| Variable                   | Default                 | Notes                                                                                                                                                                                       |
| -------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`, `HOST`             | `4173`, `0.0.0.0`       |                                                                                                                                                                                             |
| `API_INTERNAL_URL`         | `http://localhost:3000` | Where the web server reaches the API (proxy and SSR). Read at runtime. Compose: `http://api:3000`.                                                                                          |
| `PUBLIC_URL`               | unset                   | Public origin. An https value enables HSTS and `upgrade-insecure-requests` in the CSP and feeds canonical URLs.                                                                             |
| `NILEO_ADMIN_ONLY` | `false` | Serve the team dashboard and authentication pages. See [running a custom frontend](self-hosting.md#running-a-custom-frontend). |
| `WEB_HSTS`                 | unset                   | `true` forces HSTS without an https `PUBLIC_URL`.                                                                                                                                           |
| `WEB_DIST_DIR`             | `apps/web/dist`         | Absolute path to a Vite bundle with `client` and `server` directories. Use a directory under `apps/web` for local previews so Bun resolves the workspace dependencies.                       |
| `WEB_TRUST_PROXY`          | `false`                 | Visitor address from the last `X-Forwarded-For` entry; only behind a proxy you operate. Refused at startup when `WEB_PUBLISH` is not loopback (`WEB_TRUST_PROXY_UNSAFE_OK=true` overrides). |
| `WEB_PUBLISH`              | unset                   | Host binding of the published port; compose passes it so the check above can run.                                                                                                           |
| `WEB_IDLE_TIMEOUT_SECONDS` | `30`                    | Idle connection timeout. `/api/sync/stream` is exempt (its heartbeat is longer than Bun's 10 s default).                                                                                    |
| `WEB_MAX_BODY_BYTES`       | `1048576`               | Largest request body; bigger ones get `413`.                                                                                                                                                |

## Production compose (`compose.prod.yaml`)

| Variable                              | Default            | Notes                                                                                                                              |
| ------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `POSTGRES_PASSWORD`                   | none, **required** | Also builds `DATABASE_URL` for the services.                                                                                       |
| `SOB_DATABASE_NAME`                   | `sob`              | Existing Postgres database for the migrator, API, worker and owner setup.                                                        |
| `VALKEY_KEY_PREFIX`                   | `sob:`             | Shared API and worker cache namespace. Use a fresh one when restoring a backup.                                                   |
| `SYNC_REPLICA_GENERATION`            | `initial`          | Stable sync generation on ordinary deploys. Use a unique value when activating a restored database. |
| `BETTER_AUTH_SECRET`                  | none, **required** | See above.                                                                                                                         |
| `PUBLIC_URL`                          | none, **required** | Becomes `BETTER_AUTH_URL`, `TRUSTED_ORIGINS`, `NOTIFY_PUBLIC_URL` and the web `PUBLIC_URL`. No trailing slash.                     |
| `SOB_TAG`                             | `local`            | Image tag (`sob-api:<tag>`, `sob-web:<tag>`).                                                                                      |
| `SOB_API_IMAGE`, `SOB_WEB_IMAGE`       | unset              | Prebuilt image references from the release notes. Set both to digest references for a prebuilt deployment. |
| `WEB_PUBLISH`                         | `127.0.0.1:4173`   | Host binding of the web port.                                                                                                      |
| `SITE_ADDRESS`                        | `localhost`        | Caddy (`tls` profile): public host name. Certificate-expiry contact: uncomment the `email` block at the top of `docker/Caddyfile`. |
| `CADDY_HTTP_PORT`, `CADDY_HTTPS_PORT` | `80`, `443`        | Caddy host ports.                                                                                                                  |
| `OWNER_EMAIL`, `OWNER_PASSWORD`       | unset              | Used by the `bootstrap-owner` one-shot (`--profile setup`).                                                                        |

The production services also receive `AUTH_REQUIRE_EMAIL_VERIFICATION`, `NOTIFY_EMAIL_PROVIDER`, `SMTP_URL`, `RESEND_API_KEY`, `RESEND_API_KEY_FILE`, `NOTIFY_EMAIL_FROM`, `NOTIFY_SMS_PROVIDER`, `TWILIO_*`, `NOTIFY_DEFAULT_LOCALE`, `METRICS_TOKEN` and `WEB_TRUST_PROXY`. Other API variables require an explicit entry in the `api` environment block (`&api-env`, shared by `worker` and `bootstrap-owner`).

## Development compose (`compose.yaml`) and tooling

| Variable                                                                                        | Notes                                                                                    |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`                                                                            | Export before `docker compose up api web`; not required for postgres and valkey only.    |
| `E2E_OWNER_EMAIL`, `E2E_OWNER_PASSWORD`                                                         | Owner credentials for a separately started Playwright test stack.                        |
| `E2E_BASE_URL`, `E2E_MAILPIT_URL`                                                               | Standalone web origin (default `http://localhost:4173`) and Mailpit API (`http://localhost:8025`). |
| `E2E_FINANCIAL_FIXTURE`, `E2E_POS_FIXTURE`, `E2E_CALENDAR_FIXTURE`                               | Set one to `true` to run that suite against the isolated local test stack with seeded credentials. |
| `E2E_AUTH_SECRET`                                                                               | The API's `BETTER_AUTH_SECRET`; enables the opt-out link e2e tests and screenshots.      |
| `K6_EMAIL`, `K6_PASSWORD`, `BASE_URL`, `API_PREFIX`, `ORIGIN`, `VUS`, `DURATION`, `ROUNDS`, `K` | k6 scenarios, see [k6/README.md](../k6/README.md).                                       |
| `PG_MODE`, `PG_CONTAINER`                                                                       | Backup and restore can run PostgreSQL tools inside the selected container with `PG_MODE=docker`. Use a default-port loopback URL with no options in Docker mode and `PG_MODE=native` for remote servers. |
| `SOB_TEST_API_URL`, `SOB_TEST_EMAIL`, `SOB_TEST_PASSWORD`                                       | Desktop headless sync tests.                                                             |
| `SOB_TEST_IMPORTED_WAITLIST`                                                                    | Fixture ID supplied by the smoke script when `SMOKE_DESKTOP=1`. Used only by the desktop integration test. |

## Booksy import and recovery tools

Set these variables through a private environment file or for a single command. The production API and worker use `DATABASE_URL`.

| Variable | Default | Notes |
| --- | --- | --- |
| `BOOKSY_REHEARSAL_DATABASE_URL` | unset | Required by the Booksy rehearsal, consultation, backup and candidate-report commands. Use the private connection file for the designated local database and keep the credentials out of command output. |
| `BOOKSY_RECOVERY_PASSPHRASE_FILE` | unset | Optional private passphrase file for OpenPGP decryption during portable recovery or a scheduling rehearsal. The file must be accessible only to the invoking user. |

Booksy tools use the explicit TCP endpoint and database name in their private connection URL. A conflicting `PGDATABASE`, port override, host override or Unix socket is rejected before opening the connection. Include the port in the URL when the local PostgreSQL container uses a port other than 5432.

## Desktop client

| Variable                           | Default                                    | Notes                                                                    |
| ---------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------ |
| `SOB_API_URL`                      | `http://127.0.0.1:3000`                    | API origin (the web origin works too).                                   |
| `SOB_DATA_DIR`                     | `$XDG_DATA_HOME/citame/desktop` | `replica.db` and `session.json` (mode 0600).                             |
| `SOB_LANG` / `LANG`                | English                                    | `es*` selects Spain Spanish (es-ES).                                             |
| `SOB_THEME`                        | saved choice, otherwise system appearance  | `light`, `dark`, `system`; header toggle persists in the data directory. |
| `SOB_START_DATE`, `SOB_START_VIEW` | today, none                                | QA helpers: open on a day or in a dialog.                                |

## Payments

Online payments are disabled by default. See [payments.md](payments.md) for workflow and bank activation.

| Variable                      | Default | Purpose                                                                                  |
| ----------------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `PAYMENT_PROVIDER`            | `none`  | `none`, `redsys`, `stripe` or `addon`: provider for new online payments. The active one requires its complete configuration; other providers with complete credentials keep refunding and settling the payments they hold. |
| `PAYMENT_HOOKS_ALLOW_PRIVATE` | `false` | Lets terminals and payment notifications use `http` and private addresses, for a device on the same network as a self-hosted server. Keep it off on a shared server. |
| `REDSYS_ENVIRONMENT`          | `test`  | `test` or `live`; live requires an HTTPS public origin.                                  |
| `REDSYS_MERCHANT_CODE`        | unset   | Bank-provided 9-digit FUC.                                                               |
| `REDSYS_TERMINAL`             | unset   | Bank-provided terminal, 1–3 digits.                                                      |
| `REDSYS_SECRET_KEY` / `_FILE` | unset   | Private bank-provided signing key. `_FILE` needs a corresponding container secret mount. |
| `REDSYS_BIZUM_ENABLED`        | `false` | Enable only when the bank has activated Bizum on this terminal.                          |
| `REDSYS_RECURRING_ENABLED`    | `false` | Explicitly start automatic membership billing on the API when Redsys is configured.     |
| `PAYMENT_TOKEN_ENCRYPTION_KEY` / `_FILE` | unset | Base64 encoding of 32 random bytes, required for recurring billing. With production Compose, mount the file in the API service when using `_FILE`. |
| `STRIPE_SECRET_KEY` / `_FILE` | unset | Secret or restricted key (`sk_`/`rk_`); `test`/`live` follows its prefix. Needs Checkout Sessions write and Refunds write. |
| `STRIPE_WEBHOOK_SECRET` / `_FILE` | unset | `whsec_` signing secret of the endpoint `<origin>/api/payments/stripe/notify`. |
| `ADDON_ENVIRONMENT` | `test` | `test` (sandbox HPP) or `live`; live requires an HTTPS public origin. |
| `ADDON_MERCHANT_ID` | unset | Merchant ID issued by Addon Payments. |
| `ADDON_ACCOUNT` | `internet` | Sub-account that receives the charges. |
| `ADDON_SHARED_SECRET` / `_FILE` | unset | Shared secret used to sign HPP requests and verify responses. |
| `ADDON_REBATE_PASSWORD` / `_FILE` | unset | Rebate (refund) password. Without it, Addon refunds must be made in the Addon portal and reconciled in Nileo. |
