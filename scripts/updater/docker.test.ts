import { Controller } from "./controller";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupDocker, deployDocker } from "./docker";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(layout = "hosted") {
  const dir = mkdtempSync(join(tmpdir(), "nileo-test-"));
  dirs.push(dir);
  const file = join(dir, `compose.${layout}.yaml`);
  writeFileSync(file, "");
  writeFileSync(
    join(dir, "docker"),
    `#!/bin/sh
echo "$*" >> calls
case "$*" in
  *config*) echo '{"services":{"api":{"environment":{"DATABASE_URL":"postgres://sob:pw@postgres:5432/tenant"}}}}' ;;
  *pg_dump*) printf archive ;;
  *pg_restore*) test "$(cat)" = archive && test ! -f corrupt ;;
  *migrate.ts*) test ! -f failed ;;
esac
`,
    { mode: 0o700 },
  );
  const env = {
    PATH: dir + ":" + process.env.PATH,
    NILEO_UPDATE_PROVIDER: "docker",
    NILEO_UPDATE_COMPOSE_FILE: file,
    NILEO_UPDATE_BACKUP_DIR: join(dir, "backups"),
  };
  return { dir, env, calls: () => readFileSync(join(dir, "calls"), "utf8") };
}

for (const layout of ["hosted", "prod"]) {
  test(`${layout} pins all services and supports reverting the release`, async () => {
    const { dir, env, calls } = fixture(layout);
    for (const version of ["1.2.3", "1.2.2"]) {
      await deployDocker(env, version);
      const pins = JSON.parse(
        readFileSync(join(dir, "compose.nileo-update.yaml"), "utf8"),
      ).services;
      const services =
        layout === "prod" ? ["api", "worker", "migrate", "bootstrap-owner"] : ["api", "setup"];
      for (const name of services)
        expect(pins[name].image).toBe("ghcr.io/citame-app/nileo-api:" + version);
      expect(pins.web.image).toBe("ghcr.io/citame-app/nileo-web:" + version);
    }
    expect(calls()).toMatch(
      /pull .*api web[\s\S]*run .*bun packages\/db\/src\/scripts\/migrate.ts[\s\S]*up .*--no-build .*api/,
    );
    if (layout === "prod") expect(calls()).toMatch(/up .*worker/);
  });
}

test("rejects arbitrary tags and compose files before invoking Docker", async () => {
  const { dir, env } = fixture();
  for (const tag of ["latest", "1.2.3;id", "1.0.0\n", "../1.0.0"])
    await expect(deployDocker(env, tag)).rejects.toThrow();
  await expect(
    backupDocker({ ...env, NILEO_UPDATE_COMPOSE_FILE: join(dir, "evil.yaml") }),
  ).rejects.toThrow();
  expect(readdirSync(dir)).not.toContain("calls");
});

test("failed migration keeps the prior override and skips restart", async () => {
  const { dir, env, calls } = fixture();
  const previous = join(dir, "compose.nileo-update.yaml");
  writeFileSync(previous, "services: {}");
  writeFileSync(join(dir, "failed"), "");
  await expect(deployDocker(env, "1.0.0")).rejects.toThrow();
  expect(calls()).not.toContain(" up ");
  expect(readFileSync(previous, "utf8")).toBe("services: {}");
});

test("keeps only backups that pg_restore can read", async () => {
  const { dir, env, calls } = fixture("prod");
  await backupDocker(env);
  expect(calls()).toMatch(/pg_dump .*tenant/);
  const files = readdirSync(env.NILEO_UPDATE_BACKUP_DIR);
  expect(files).toHaveLength(1);
  writeFileSync(join(dir, "corrupt"), "");
  await expect(backupDocker(env)).rejects.toThrow();
  expect(readdirSync(env.NILEO_UPDATE_BACKUP_DIR)).toEqual(files);
});

test("the controller never runs a second migration after a failed pre-deploy migration", async () => {
  const { env, dir, calls } = fixture();
  writeFileSync(join(dir, "failed"), "");
  const c = new Controller({
    provider: "docker",
    current: async () => "1.0.0",
    latest: async () => "1.1.0",
    deploy: (v) => deployDocker(env, v),
    verify: async () => false,
    save: () => {},
  });
  await c.check();
  await c.install("1.1.0", false);
  expect(calls().split("migrate.ts").length - 1).toBe(1);
  expect(c.status().error).toBe("preflight");
});
