# Update Nileo

Desktop and the web installation update independently. Both look for a newer
stable version on [GitHub Releases](https://github.com/citame-app/nileo/releases).
A push to main, a CI artifact or a prerelease will not trigger an update.
Install the first version with update support manually.

## Desktop

Launch the installed Linux x86_64 executable or the signed Nileo.app on Intel
or Apple Silicon. Desktop checks GitHub at startup and every six hours.
A download arrow with a dot appears at the lower left. Hover to see the version.
Save your work, then click once. The progress ring tracks the download.
Desktop checks the size and SHA-256 digest from GitHub and runs the candidate's
SQLite startup probe. macOS also checks the signing team and Gatekeeper assessment.

Desktop swaps the files on the same filesystem and launches the new version.
The local profile remains separate. A failed download leaves the installation
untouched. If the OS cannot spawn the new executable, Desktop swaps back.
If the new process starts but fails later, reinstall a verified package manually.
Use a writable install directory. Windows and portable development builds have no
matching release package.

## Web installation

The account owner can manage updates from **Updates** in the sidebar. The
control stays hidden until you configure a controller. Enable it only when
the owner is authorized to update the entire deployment. Use one controller,
one state file and one deployment target per installation.

1. Choose [local Docker](update-docker.md) or a [hosted provider](update-providers.md).
2. Generate a random shared secret with `openssl rand -hex 32`. Put it in
   `NILEO_UPDATE_TOKEN` on the controller and the Nileo API. Keep the provider's
   separate `NILEO_PROVIDER_TOKEN` exclusively on the controller.
3. Set `NILEO_UPDATE_URL` on the API to the controller's HTTPS origin. It uses
   `/updates`. The local Compose example uses `http://updater:8788` inside
   the private Docker network. For Workers, add both API settings to the
   single centre's secret and keep the deployment workflow configuration in sync.
   Shared Workers cannot delegate deployment to an individual salon.
4. Restart the API with the settings. Sign in as owner and choose **Check for updates**.
   Confirm that the installed version is correct before scheduling anything.

The controller reads the API version from the `x-nileo-version` header of the
readiness response. It checks GitHub on startup and hourly. The UI shows
release notes and the target version. Choose **Install** to update now.
A configured backup is selected by default. Automatic installation starts
disabled and requires a backup. Choose the UTC hour and save to enable it.
A running installation refuses duplicate commands. The controller records the
scheduled attempt before starting it, including across restarts.

## Run a standalone controller

Use Bun 1.5 on a trusted host independent of the application being replaced.
Run the command from this checkout under a service supervisor. Set the private
environment variables there. Use a persistent directory writable only by that
account. Put TLS in front of the loopback listener for remote access. Route
only `/updates`, keep authorization headers private and disable proxy retries
for POST requests.

```sh
export NILEO_UPDATE_STATE=/var/lib/nileo-updater/controller.sqlite
export NILEO_UPDATE_READY_URL=https://salon.example/api/ready
# Also set NILEO_UPDATE_TOKEN and the selected provider's settings.
bun --no-env-file scripts/updater/main.ts
```

The default listener is `127.0.0.1:8788`. Override it with `NILEO_UPDATE_BIND`
and `NILEO_UPDATE_PORT` when needed. For hosted backups, set
`NILEO_UPDATE_BACKUP_PROGRAM` to an absolute path to a trusted executable.
It receives no arguments and must finish and verify its backup within 15 minutes.
A nonzero exit stops deployment. For Workers, use an operator-controlled
[transfer or recovery procedure](../apps/worker/src/transfer/README.md).
Keep backups and certificate keys outside the application. Test a restore before enabling the schedule.

## Recover a failed deployment

The controller waits for a healthy API reporting the requested version for up to
10 minutes, or 30 minutes on Workers. Check the web UI and background jobs separately.
An old API response while a provider job is queued cannot confirm recovery.
For an unconfirmed or interrupted job, inspect the provider queue, cancel stale
jobs and check the actual version before requesting a fresh check.
Check saved environment pins too. Avoid overlapping deployments from another system.

When the controller redeploys a previous image, it verifies the previous API
version. It never restores the database automatically. If a migration prevents
the previous version from running, stop writes and restore the verified backup
following your platform's recovery procedure. Update the controller separately
when provider APIs or the Compose layout change.

Run `bun test scripts/updater` to exercise the controller with synthetic
releases, simulated provider calls and a temporary SQLite database.

## Update channels

Update the standalone controller as well as the API and web app. Open **Updates**
as owner, select a channel and save. Older controllers retain the daily checkbox.

- **Manual** checks for stable releases and waits for an explicit installation.
- **Stable** installs newer releases at the selected UTC hour.
- **Development · main** checks every five minutes. The head of upstream main
  must match the latest push to the CI and Docker publication workflow and
  that run must have succeeded. Pending, superseded and failed builds are
  skipped. Several pushes can therefore result in one deployment.

Both automatic options require a verified backup program or Docker backup
directory. Existing daily schedules remain stable. Switching channels does
not downgrade the database. Returning to stable waits for a newer release.

Main requires a Compose provider with access to the official GHCR images
tagged with sha- and the full commit ID. Configure registry access on the
deployment host. Cloudflare Workers support stable releases only.
The API readiness response includes the build revision for these images.
The controller checks that revision even when two builds share the same
package version. Keep previous images available for rollback. Database
restoration remains a separate operator action.
