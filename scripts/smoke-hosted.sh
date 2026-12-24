#!/usr/bin/env bash
# Run only against the images loaded from this run's artifacts.
set -euo pipefail
: "${GITHUB_SHA:?Missing image revision}"
[[ $GITHUB_SHA =~ ^[0-9a-f]{40}$ ]]
export NILEO_TAG="$GITHUB_SHA" NILEO_IMAGE_PREFIX=nileo NILEO_PULL_POLICY=never
export PUBLIC_URL=https://ci.example.test OWNER_EMAIL=owner@example.test
SERVICE_PASSWORD_DB=$(openssl rand -hex 16)
SERVICE_PASSWORD_64_AUTH=$(openssl rand -hex 32)
SERVICE_PASSWORD_OWNER=$(openssl rand -hex 16)
export SERVICE_PASSWORD_DB SERVICE_PASSWORD_64_AUTH SERVICE_PASSWORD_OWNER
project="nileo-ci-$(openssl rand -hex 8)"
stack() {
  docker compose --env-file /dev/null -p "$project" -f compose.hosted.yaml "$@"
}
trap 'stack down -v' EXIT
stack up -d --wait --wait-timeout 120
stack exec -T web bun -e '
  const response = await fetch("http://127.0.0.1:4173/api/ready", { redirect: "error" });
  if (!response.ok || (await response.json()).status !== "ready") process.exit(1);
  console.log("Hosted stack ready");
'
