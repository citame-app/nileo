# Update a Docker installation

Run the Bun controller on the Docker host, outside the application containers.
Use a trusted account that can run Docker Compose and pull the Nileo images.
Protect its environment, Docker credentials and Compose directory. Anyone who
can change the Compose file can run commands on the host.

Start with an existing installation with PostgreSQL and Valkey running. Keep
the installation variables in the `.env` file beside the Compose file. The
controller passes only `PATH`, `HOME` and `DOCKER_CONFIG` to Docker. Use the
local daemon and the base Compose file without extra overlays.

Set these variables in the controller's environment.

```sh
export NILEO_UPDATE_PROVIDER=docker
export NILEO_UPDATE_COMPOSE_FILE=/srv/nileo/compose.hosted.yaml
export NILEO_UPDATE_BACKUP_DIR=/var/backups/nileo
```

For production, use the absolute path of `compose.prod.yaml`. If you started
Compose with `-p`, set `NILEO_UPDATE_COMPOSE_PROJECT` to the same project name.
Run one controller per installation. Give it write access to the Compose
directory and a private backup directory outside the web root.

## Check the backup

Schedule a maintenance window and pause writes before backup. The old
application can still run during migration.

`backupDocker` reads the API database name from the rendered Compose configuration.
It runs `pg_dump` inside the project's PostgreSQL container and streams a custom
archive to a private file. Only archives that `pg_restore` reads through to the
end receive the `.dump` extension.

Keep a copy off the host. Test restores on a separate database. Set your own
retention policy. Back up files and keys separately, including fiscal certificates.

## Keep the selected version

`deployDocker` takes a release version such as `1.2.3`. It pulls
`ghcr.io/citame-app/nileo-api` and `ghcr.io/citame-app/nileo-web` at that tag.
It runs migrations without bootstrapping the owner, then recreates the API,
web service and production worker where present.

Include the generated override in subsequent Compose commands. For example,
check the selected images with this command.

```sh
docker compose -f "$NILEO_UPDATE_COMPOSE_FILE" \
  -f "$(dirname "$NILEO_UPDATE_COMPOSE_FILE")/compose.nileo-update.yaml" config --images
```

Keep using the original project name. Running the base file alone can revert
the pins. Avoid `--build` with release images.

The controller checks the running version and can redeploy the previous version.
Image rollback requires registry access and a compatible database schema.
It leaves the database in place. If a migration breaks compatibility, stop
writes and follow your tested database recovery procedure.

## Run the updater as a separate Compose project

Use [compose.updater.yaml](../compose.updater.yaml) on a Linux Docker host
with the standard Docker socket. Access to this socket gives the controller
effective control over the host. Restrict write access to the project and
controller code. The API has no socket mount.

Set `NILEO_UPDATE_URL=http://updater:8788` and the shared `NILEO_UPDATE_TOKEN`
in the installation's private environment. Recreate the API. Export the same
token in the operator shell. Run the following in the project directory.
Replace the example project and network with the existing names from
`docker compose ls` and `docker network ls`. Choose a directory outside the
project for the state and backups.

```sh
export NILEO_UPDATE_COMPOSE_PROJECT=nileo
export NILEO_UPDATE_NETWORK=nileo_backend
export NILEO_UPDATE_PROJECT_DIR="$PWD"
export NILEO_UPDATE_COMPOSE_FILE="$PWD/compose.hosted.yaml"
export NILEO_UPDATE_DATA_DIR="$HOME/.local/share/nileo-updater"
export NILEO_UPDATE_UID="$(id -u)" NILEO_UPDATE_GID="$(id -g)"
export NILEO_UPDATE_DOCKER_GID="$(stat -c %g /var/run/docker.sock)"
install -d -m 700 "$NILEO_UPDATE_DATA_DIR"
docker compose -f compose.updater.yaml up --build -d
```

For production Compose, use `compose.prod.yaml` and the installation's default
network instead. The project directory must be mounted at its original path
and writable by the controller so it can store the version override.
The container example requires public image access. Use the host process with
a configured Docker credential helper for private registries.
