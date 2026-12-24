# Update an existing hosted installation

Keep the updater on a separate trusted host. Set the following variables in the
controller's private environment. Keep provider credentials out of the web app,
Compose resource, workflow inputs and logs.

| `NILEO_UPDATE_PROVIDER` | `NILEO_UPDATE_ID` | `NILEO_PROVIDER_TOKEN` |
| --- | --- | --- |
| `coolify` | Compose **service** UUID | Coolify bearer token with service write and deploy permissions |
| `dokploy` | Raw Docker Compose resource ID | Dokploy API key with read, environment write and deploy access |
| `portainer` | Numeric standalone stack ID | Portainer API key with stack read and update access |
| `komodo` | Inline stack ID | Komodo API key with stack read, write and execute access. Set `NILEO_UPDATE_SECRET` to its paired secret. |
| `cloudflare` | GitHub `owner/repository` containing the workflow | Fine-grained GitHub token with Actions write access to that repository |

For the four Compose providers, set `NILEO_PROVIDER_URL` to the panel's HTTPS
origin, such as `https://panel.example.org`. Omit paths, query strings and
credentials. The controller rejects redirects. Cloudflare always uses GitHub's
public API and ignores this variable.

## Prepare a Compose resource

1. Follow the [hosted setup](deploy-actions.md#coolify-dokploy-portainer-and-komodo).
   Copy [compose.hosted.yaml](../compose.hosted.yaml) into the provider's editor.
   Keep the image variables intact. Disable automatic deployments and competing
   tag overrides.
2. Set one explicit `NILEO_TAG` in the resource environment to your installed
   image version. Use bare versions such as `1.2.3`. In Dokploy and Komodo use
   one assignment per line with simple values or single-line quoted values.
3. Check that the provider uses these settings for Compose interpolation.
   Use the setup below for your panel.

- [Coolify](https://coolify.io/docs/api/endpoints/services/update-env-by-service-uuid)
  patches the existing service variable and requests a restart with image pulling.
- [Dokploy](https://docs.dokploy.com/docs/api/compose) requires **Create Env File**
  enabled. The adapter saves the updated environment and queues a Compose deploy.
- [Portainer](https://github.com/portainer/portainer-skills/blob/main/portainer-api/references/stacks.md)
  reads the editor stack and file, then submits the same file with updated
  variables, image pulling enabled and pruning disabled. Git stacks and Swarm
  stacks are unsupported.
- [Komodo](https://komo.do/docs/ecosystem/api) requires inline file contents.
  Keep the default `.env` path. The adapter updates the stack environment and
  calls `DeployStack` with automatic pulling enabled.

Dokploy, Portainer and Komodo return the current environment to the controller.
Give it access to unmasked values and avoid concurrent edits during updates.
If a deploy request fails after a write, the saved tag may already have changed.
Inspect the panel before retrying. A successful request can still be queued.

## Prepare Cloudflare Workers

Configure the [Cloudflare environment](deploy-actions.md#cloudflare-workers) in your repository,
protect `main`, and restrict the `cloudflare` environment to that branch.
Keep the [deployment workflow](../.github/workflows/deploy-cloudflare.yml) on
the default branch and on `main`. Store the salon configuration and Cloudflare
credentials in the GitHub environment.

The controller [dispatches the workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)
on `main` with `publish` enabled and a bare version. The runner checks that
`citame-app/nileo` has a published stable release for the matching `v` tag,
resolves that upstream tag to a commit and checks out that SHA. This trusts
the upstream release code with deployment secrets. Protect release tags from
changes. A fork's application changes are excluded from versioned builds.

For a manual run, leave the version empty to build the dispatch commit in
your repository. Leave **Publish** unchecked for a dry run. Check the Actions
run for approvals and the deployment result.
