# Self-hosting guide

From an empty server to a salon taking bookings, with HTTPS, email, backups and upgrades. Written for one salon on one machine. The day-two details (metrics, housekeeping, secrets rotation) are in [operations.md](operations.md); every variable is in [env-reference.md](env-reference.md).

What the production stack is (`compose.prod.yaml`): Postgres 18, Valkey 9, the API, a worker (reminders and housekeeping), the web server, and an optional Caddy for HTTPS. Only the web service listens on a host port (loopback by default); the databases are never exposed.

## 1. Requirements

| Item     | Minimum                                                     | Notes                                                                                                                                                                                   |
| -------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server   | 1 vCPU, 2 GB RAM, 10 GB disk, Linux x86_64 or arm64         | Container limits in the compose file add up to about 3.5 GB at their ceiling; real use is far below it. The load figures in [performance.md](performance.md) were measured on a laptop. |
| Software | Docker Engine 26+ with the Compose plugin, `git`, `openssl` | Nothing else is installed on the host; images build from source (a few minutes the first time).                                                                                         |
| Network  | A public IPv4 (or IPv6) address, ports 80 and 443 open      | Port 80 is needed by Let's Encrypt validation.                                                                                                                                          |
| Domain   | A host name you control, e.g. `salon.example`               | Cookies are `Secure`, so the public site must be https.                                                                                                                                 |
| Email    | An SMTP account or a Resend API key              | Required: clients must confirm their address, and reminders go out by email. See section 4.                                                                                             |

## 2. DNS and TLS

1. Create an `A` (and `AAAA` if you have IPv6) record for `salon.example` pointing at the server.
2. Make sure nothing else listens on 80 and 443, and that the firewall allows both (and 443/udp for HTTP/3).
3. TLS is automatic: with the `tls` profile, Caddy obtains and renews a Let's Encrypt certificate for `SITE_ADDRESS`. Set `SITE_ADDRESS` to the bare host name (`salon.example`, no scheme). For the expiry-notice contact, uncomment the `email` block at the top of `docker/Caddyfile`.
4. Already have a load balancer or nginx? Skip the profile, keep `WEB_PUBLISH=127.0.0.1:4173`, and proxy to it. Keep `WEB_TRUST_PROXY=true` only if your proxy appends the visitor's address to `X-Forwarded-For`; stream `/api/sync/stream` unbuffered (Server-Sent Events).

## 3. Get the code and configure it

```bash
git clone <your fork or this repository> /srv/sob && cd /srv/sob
git checkout <reviewed-release-tag-or-commit>  # pin the exact revision being deployed
```

Copy [`.env.example`](../.env.example) to `/srv/sob/.env` (it is git-ignored; `chmod 600`) and fill the required values, or generate a minimal file below. Generate the secrets once and **keep them stable**: changing `BETTER_AUTH_SECRET` signs everyone out and breaks old unsubscribe links.

```bash
umask 077
cat > .env <<EOF
POSTGRES_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')
BETTER_AUTH_SECRET=$(openssl rand -base64 32)
PUBLIC_URL=https://salon.example
SMTP_URL=smtps://user:password@smtp.example:465
NOTIFY_EMAIL_FROM=Nileo <no-reply@salon.example>
SITE_ADDRESS=salon.example
SOB_TAG=local
EOF
```

`PUBLIC_URL` has no trailing slash. URL-encode special characters in the SMTP user and password (`@` becomes `%40`). The full table, including SMS, metrics and retention settings, is in [env-reference.md](env-reference.md). Prefer Docker secrets? Use the `*_FILE` variants.

### Running a custom frontend

For an embedded booking flow, install [@nileo/booking](../packages/booking/README.md). Run database migrations, configure outbound mail and enable online bookings. Open **Settings → Integrations → Embedded bookings** as the owner to set allowed origins and optional Cloudflare Turnstile keys. Settings are encrypted using a key derived from `BETTER_AUTH_SECRET`. Keep that secret stable and back it up separately. Each storefront needs its own exact origin. The components work with either value of `NILEO_ADMIN_ONLY`. An empty custom list disables the embedded API. To restore the server default, select **Use server domains**.

Set `NILEO_ADMIN_ONLY=true` on the **web** service to use Nileo as the team dashboard. Opening `/` sends visitors to sign-in and signed-in team members to their calendar. The built-in booking pages, public profile, widget, registration form and customer portal are unavailable. Keep the default `false` to serve the full site.

The web service still proxies `/api/*`. A separate frontend can use the API, subject to its usual authentication and booking rules. This setting does not pause online bookings, restrict API access or change allowed origins. If you send customers verification, recovery or booking links, check their destinations before switching. Links to disabled pages will no longer open the customer interface.

To also prevent new public accounts, set `NILEO_DISABLE_PUBLIC_SIGNUP=true` on the **API**. Leave it unset if your frontend handles registration. Existing accounts can still sign in.

With Compose, set the variables in `.env` and recreate the affected services with `docker compose -f compose.prod.yaml up -d --wait` using images that support these options. Neither option requires rebuilding those images.

## 4. Email setup

Production Compose defaults to SMTP. To send through the Resend HTTPS API, replace the `SMTP_URL` line in the example with `NOTIFY_EMAIL_PROVIDER=resend` and `RESEND_API_KEY` from your secret manager. Use a verified domain in `NOTIFY_EMAIL_FROM`. The API and the background worker need the same settings.

Any SMTP provider works (Postmark, SES, Mailgun, Brevo, your hosting provider, a self-run server). You need three things:

- the SMTP URL: `smtps://user:pass@host:465` (implicit TLS) or `smtp://user:pass@host:587` (STARTTLS),
- a sender address on a domain you control (`NOTIFY_EMAIL_FROM`),
- SPF, DKIM and DMARC records for that domain as your provider describes them; without them, confirmation emails land in spam and clients cannot sign up.

Test before opening the doors: after the stack is up, sign up with a personal address on the site and check that the confirmation arrives. If it does not, check `accountEmails` in the owner notification stats and `account_email_outbox.last_error`, then your provider's logs. Addresses and action links are not logged. To run without email on a private network, set `AUTH_REQUIRE_EMAIL_VERIFICATION=false` and `NOTIFY_EMAIL_PROVIDER=none` explicitly: the API refuses to start in production with verification required and no provider, on purpose.

Reminders run only when the worker is running (it is its own service here) and a provider is set. SMS is optional and has regulatory implications: read [notifications.md](notifications.md) first.

## 5. First start and the owner account

```bash
docker compose -f compose.prod.yaml up -d --build --wait    # postgres, valkey, one-shot migrate, api, worker, web
docker compose -f compose.prod.yaml --profile tls up -d --wait --wait-timeout 90      # Caddy: HTTPS on 80/443
```

The `migrate` service creates the schema and the double-booking constraint; the API and worker start only after it succeeds.

Create the **owner** (the only account that can administer the salon; sign-up always creates clients). Idempotent: running it again changes nothing.

```bash
OWNER_EMAIL=you@salon.example OWNER_PASSWORD='a long passphrase of your own' OWNER_NAME='Your Name' \
  docker compose -f compose.prod.yaml --profile setup run --rm bootstrap-owner
```

Then open `https://salon.example/sign-in`, sign in, and go to **Admin**:

1. **Settings**: salon name, timezone, slot interval, minimum notice, booking window, reminder lead times.
2. **Services**: the catalogue. A fresh database is empty. To start from generic placeholder data instead of typing everything, run once: `docker compose -f compose.prod.yaml run --rm --no-deps migrate bun packages/db/src/scripts/seed.ts` and then edit or deactivate the sample services and stylists (the seed is idempotent and is meant for trying the product).
3. **Team**: add staff (they get an invitation email and choose their own password), their weekly hours and time off.

Check the lights: `curl -s https://salon.example/healthz`, `docker compose -f compose.prod.yaml ps` (everything `healthy`, `migrate` exited 0), and make a test booking as a client. `scripts/smoke-prod.sh` does all of this automatically against a throwaway stack.

## 6. Backups

State is in Postgres. Schedule the logical dump from [operations.md](operations.md#3-backup-and-restore), copy it off the machine, and rehearse a restore before you need it:

```bash
cd /srv/sob
pg_container="$(docker compose -f compose.prod.yaml ps -q postgres)" &&
  test -n "$pg_container" &&
  PG_MODE=docker PG_CONTAINER="$pg_container" \
  DATABASE_URL="postgres://sob@localhost:5432/${SOB_DATABASE_NAME:-sob}" \
  scripts/backup.sh /srv/backups/sob-$(date -u +%F).dump
```

Valkey only holds sessions and counters; losing it signs people out and nothing more.

## 7. Upgrades

```bash
cd /srv/sob
scripts/backup.sh ...                      # always first
git fetch --tags && git checkout v0.1.1    # read the CHANGELOG entry
sed -i 's/^SOB_TAG=.*/SOB_TAG=0.1.1/' .env
scripts/upgrade-prod.sh
```

The script runs the migration before replacing services, so a failed migration leaves the old containers running. Follow the rollback procedure for earlier releases. [Operations guide](operations.md#4-upgrades-migrations-and-rollback).

For prebuilt releases, set `SOB_API_IMAGE` and `SOB_WEB_IMAGE` in `.env` to the two `ghcr.io/...@sha256:...` references in the release notes. Pull both references, then run `scripts/upgrade-prod.sh --prebuilt`. Compose uses the API digest for migration, the API service and the worker.

## 8. The desktop client

The Linux front-desk app (`apps/desktop`) points at your site: `SOB_API_URL=https://salon.example`. It signs in with an owner or staff account and works offline, syncing when the connection returns. See [apps/desktop/README.md](../apps/desktop/README.md); the release workflow requires a Linux archive with a checksum before publishing. It is an executable bundle, not a system installer; the machine still needs the graphics libraries listed in that README.

## 9. Troubleshooting

| Symptom                                                                   | Look at                                                                                                                                               |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker compose up` fails with "set POSTGRES_PASSWORD" / "set PUBLIC_URL" | The `.env` file is missing a required variable, or you are not in the directory that holds it.                                                        |
| API container restarts, log says `Invalid environment configuration`      | The message lists every problem: secret shorter than 32 characters, missing `SMTP_URL` or `RESEND_API_KEY`, verification required with no provider.                       |
| Cannot sign in, page reloads on submit                                    | Cookies are `Secure`: you must use https (or `localhost`). Check that `PUBLIC_URL` is exactly the address in the browser bar.                         |
| Sign-up "check your inbox" but nothing arrives                            | Provider credentials or sender domain (spam folder, SPF/DKIM). Check owner `accountEmails` queue stats and safe outbox error codes.                       |
| Caddy cannot get a certificate                                            | DNS not pointing at the server yet, ports 80/443 closed, or another service holds them. `docker compose ... logs caddy`.                              |
| Everybody gets 429 "rate_limited"                                         | All visitors share one address: the proxy does not append `X-Forwarded-For`, or `WEB_TRUST_PROXY` is wrong.                                           |
| `/ready` is 503                                                           | The body names `database` or `valkey`; check that container's health and logs.                                                                        |
| Reminders never go out                                                    | Worker not running (`ps`), no provider configured, or the appointment is not yet inside a reminder window; `GET /admin/notifications/stats` as owner. |
| "Slot taken" when two people book at once                                 | Normal: the database constraint decided who was first.                                                                                                |
| Disk fills up                                                             | Docker logs rotate (10 MB x 5); Postgres growth is the sync log and reminders, trimmed daily by housekeeping.                                         |

Still stuck? Open an issue with the `X-Request-Id` of the failing request and the relevant JSON log lines (no secrets), or follow [SECURITY.md](../SECURITY.md) if it is a vulnerability.
