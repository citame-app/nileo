FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS base
WORKDIR /app

# Prune the monorepo down to @sob/api and its workspace dependencies.
FROM base AS pruner
COPY . .
RUN bunx turbo@2.11.17 prune @sob/api --docker

# Install dependencies first so this layer is cached until a manifest changes.
FROM base AS installer
COPY --from=pruner /app/out/json/ .
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile --production
COPY --from=pruner /app/out/full/ .

FROM base AS runner
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/* && install -d -m 700 -o bun -g bun /var/lib/nileo-certificates /var/lib/nileo-key
ENV NODE_ENV=production
COPY --from=installer --chown=bun:bun /app .
COPY LICENSE /app/LICENSE
ARG NILEO_BUILD_REVISION
ENV NILEO_BUILD_REVISION=$NILEO_BUILD_REVISION
USER bun
EXPOSE 3000
CMD ["bun", "apps/api/src/index.ts"]
