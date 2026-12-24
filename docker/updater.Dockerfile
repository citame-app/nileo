FROM docker:29-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 AS cli
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
RUN docker compose version
WORKDIR /app
COPY LICENSE ./
COPY scripts/updater/main.ts scripts/updater/controller.ts scripts/updater/docker.ts scripts/updater/providers.ts scripts/updater/server.ts ./
ENTRYPOINT ["bun","--no-env-file","main.ts"]
