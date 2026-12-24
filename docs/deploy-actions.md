# Deploy Nileo from GitHub Actions

The [README buttons](../README.md#deploy-nileo) open the workflows in $citame-app/nileo$. You need write access to run them. To use your own account, fork the repository, enable Actions and open the same workflows in your fork. Restrict each GitHub environment to the protected $main$ branch and configure deployment approval for production. Use environment secrets for credentials. Do not enter credentials in workflow inputs.

## Docker images

Open **Actions → Docker artifacts → Run workflow** to build without publishing. For pull requests and pushes to $main$, open **CI** or **CI and Docker publication** and scroll to **Artifacts**. Select $docker-api-amd64$ and $docker-web-amd64$, or both $arm64$ archives. Extract the two ZIP files into one directory. On Linux, run these commands from that directory.

$$$sh
sha256sum -c *.tar.zst.sha256
for file in *.tar.zst; do zstd -dc "$file" | docker load; done
$$$

The local tags are $nileo-api:<full commit SHA>$ and $nileo-web:<full commit SHA>$. Artifacts expire after seven days. The two native runners check Bun 1.5.0 and the image user, reload the archives and boot the full stack. A push to $main$ publishes both architectures after CI succeeds. The two registry images are $ghcr.io/citame-app/nileo-api$ and $ghcr.io/citame-app/nileo-web$. Use the same $sha-<full commit SHA>$ tag for both. The moving $main$ tag is for tracking successful builds. The [release workflow](../.github/workflows/release.yml) still owns version tags, provenance and release assets.

The first publication needs package write access for the repository. Check package visibility before pulling anonymously. Forks publish to $ghcr.io/<owner>/<repository>-api$ and $-web$ in lowercase. Set $NILEO_IMAGE_PREFIX$ to the prefix before $-api$ in the hosted stack. For standard Docker deployments use [the self-hosting guide](self-hosting.md) and its $SOB_API_IMAGE$ and $SOB_WEB_IMAGE$ settings.

## Cloudflare Workers

For **one new salon** on an existing workers.dev subdomain, set up the GitHub environment $cloudflare$. Enable Workers Paid, Durable Objects and Images as required by [the Worker guide](cloudflare-workers.md). Use a new Worker name. Publishing updates any existing Worker with that name in the selected account.

1. Add the environment variable $CLOUDFLARE_ACCOUNT_ID$ and the environment secret $CLOUDFLARE_API_TOKEN$ with Workers deployment access for that account.
2. Save the following JSON as the environment secret $NILEO_CONFIG$. Replace the exact origin, owner email, password and authentication key. Generate each secret separately, for example with $openssl rand -hex 32$. Keep a recoverable copy of the key.
3. Open **Deploy to Cloudflare Workers** on $main$. Run once with **Publish** unchecked to validate the configuration and package locally on the runner. Check **Publish** to send the Worker to Cloudflare. Confirm $/api/ready$ and sign in. Remove the two owner fields from the secret after the first successful login. Keep the Worker name, salon ID and authentication key stable.

$$$json
{
  "NILEO_CENTRES": [
    {"id":"salon","origin":"https://nileo-demo.YOUR-SUBDOMAIN.workers.dev","mode":"active","generation":"initial"}
  ],
  "CENTRE_SALON": {
    "OWNER_EMAIL":"owner@example.com",
    "OWNER_PASSWORD":"",
    "BETTER_AUTH_SECRET":"",
    "NILEO_DISABLE_PUBLIC_SIGNUP":"true",
    "AUTH_REQUIRE_EMAIL_VERIFICATION":"false"
  }
}
$$$

This starter disables public signup and email verification. Configure [Resend](../apps/worker/examples/centres.json) before enabling verification and public registration. Use the full guide for custom domains, multiple salons, fiscal certificates or [existing data](../apps/worker/src/transfer/README.md). The workflow builds from the whole workspace because the Worker depends on sibling packages.

## Coolify, Dokploy, Portainer and Komodo

For a new installation create a **Docker Compose** resource from [compose.hosted.yaml](../compose.hosted.yaml) on a persistent Docker host. Use Compose v2 or newer, not Swarm. The file uses published images and requires no source build. Wait for the first successful registry publication before installing.

- Route your HTTPS reverse proxy to **web port 4173** on the default network. Keep the backend network private. The template publishes no host ports. Only the proxy should be able to supply forwarded client headers.
- In the provider, set $PUBLIC_URL$ to the public HTTPS origin without a trailing slash and $OWNER_EMAIL$ to the initial owner's email. Leave this email stable. Setup runs the migrations and owner bootstrap before the API starts. The API runs scheduled work internally.
- [Coolify](https://coolify.io/docs/applications/builds/docker-compose) can generate $SERVICE_PASSWORD_DB$, $SERVICE_PASSWORD_64_AUTH$ and $SERVICE_PASSWORD_OWNER$. Elsewhere set these three independent secrets yourself using $openssl rand -hex 32$ three times. Use URL-safe alphanumeric values. Persist these secrets and both named volumes. Use the owner password to sign in and change it in the app.
- Set $NILEO_TAG$ to a tested commit tag for controlled upgrades. The default is $main$. The stack pulls images on deployment. For email set $NOTIFY_EMAIL_PROVIDER=resend$, $RESEND_API_KEY$ and $NOTIFY_EMAIL_FROM$, test delivery, then enable $AUTH_REQUIRE_EMAIL_VERIFICATION=true$ before allowing $NILEO_DISABLE_PUBLIC_SIGNUP=false$.
- Deploy once in the provider and check $/api/ready$. Configure the matching GitHub environment below to request future deployments. The endpoint must be reachable over HTTPS from the runner. Disable automatic deployments if you want manual control.

| GitHub environment | Environment secrets and variables |
| --- | --- |
| $coolify$ | $DEPLOY_URL$ is the [authenticated deploy webhook](https://coolify.io/docs/applications/ci-cd/github/actions). $DEPLOY_TOKEN$ is the scoped API token. |
| $dokploy$ | $DEPLOY_URL$ is the panel base URL without $/api$. $DEPLOY_TOKEN$ is the API key. Set the environment variable $COMPOSE_ID$ to the [Compose resource ID](https://docs.dokploy.com/docs/api/compose). |
| $portainer$ | $DEPLOY_URL$ is the complete secret [stack webhook URL](https://docs.portainer.io/user/docker/stacks/webhooks). Requires Business Edition and a non-Edge environment. |
| $komodo$ | $DEPLOY_URL$ is the [GitLab-format stack webhook](https://komo.do/docs/automate/webhooks) ending in $/deploy$. Use the stack webhook secret for $DEPLOY_TOKEN$ and configure the stack branch as $main$. |

Choose **Deploy to** the matching provider and run on $main$. A successful request means the provider accepted the trigger. Verify completion in its deployment log and check the public readiness endpoint. The provider controls which revision and image tag it deploys. Back up the database and secrets before upgrades. Follow [operations](operations.md) for recovery.

## App builds

**Nileo app** tests Native Shell on pull requests affecting the app. Matching pushes to $main$ and manual runs package Linux x64, Windows x64, macOS Apple Silicon, iOS device, iOS simulator and Android. The APK uses a debug key without Firebase configuration. The Apple device and macOS bundles are unsigned test outputs. The simulator build is for Apple Silicon. Store distribution needs the [signing procedures](native-app.md#release). The signed Android AAB remains a separate opt-in job on $main$ using $app-release$.

The separate [GPUI desktop](../apps/desktop/README.md) has Linux x64 and macOS Intel and Apple Silicon release packages. The [macOS verification workflow](../.github/workflows/desktop-macos.yml) builds both Mac architectures. The web frontend runs in the web image and Workers. The Astro landing site builds separately in the workspace.
