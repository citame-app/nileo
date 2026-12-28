import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { PreflightError, revision } from "./controller";

type Env = Record<string, string | undefined>;

function installation(env: Env) {
  const file = env.NILEO_UPDATE_COMPOSE_FILE;
  if (
    env.NILEO_UPDATE_PROVIDER !== "docker" ||
    !file ||
    !isAbsolute(file) ||
    !["compose.hosted.yaml", "compose.prod.yaml"].includes(basename(file))
  ) {
    throw new Error(
      "Set NILEO_UPDATE_PROVIDER=docker and NILEO_UPDATE_COMPOSE_FILE to an absolute hosted or prod Compose path",
    );
  }
  const dir = dirname(file);
  const prod = basename(file) === "compose.prod.yaml";
  const project = env.NILEO_UPDATE_COMPOSE_PROJECT;
  if (project && !/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Error("Invalid Compose project");
  const base = ["docker", "compose", "-f", file];
  if (project) base.push("-p", project);

  async function compose(
    args: string[],
    options: { override?: string; input?: number; output?: number } = {},
  ) {
    const cmd = options.override ? [...base, "-f", options.override] : base;
    const child = Bun.spawn([...cmd, ...args], {
      cwd: dir,
      env: {
        PATH: env.PATH ?? process.env.PATH,
        HOME: env.HOME ?? process.env.HOME,
        DOCKER_CONFIG: env.DOCKER_CONFIG,
      },
      stdin: options.input ?? "ignore",
      stdout: options.output ?? (args[0] === "config" ? "pipe" : "ignore"),
      stderr: "ignore",
    });
    const output =
      child.stdout instanceof ReadableStream ? await new Response(child.stdout).text() : "";
    if ((await child.exited) !== 0)
      throw new Error(
        `Docker Compose ${args[0]} failed: ${args[1] === "-T" ? args[3] : args.slice(1).join(" ")}`,
      );
    return output;
  }
  return { dir, prod, compose };
}

export async function deployDocker(env: Env, version: string): Promise<void> {
  let replacing = false;
  try {
    const { dir, prod, compose } = installation(env);
    if (
      !revision(version) &&
      (version.length > 128 ||
        !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
          version,
        ))
    ) {
      throw new Error("Expected a fixed Nileo release version");
    }
    const api = { image: `ghcr.io/citame-app/nileo-api:${version}`, pull_policy: "never" };
    const web = { image: `ghcr.io/citame-app/nileo-web:${version}`, pull_policy: "never" };
    const services = prod
      ? { api, web, worker: api, migrate: api, "bootstrap-owner": api }
      : { api, web, setup: api };
    const target = join(dir, "compose.nileo-update.yaml");
    const override = target + "." + crypto.randomUUID();
    writeFileSync(override, JSON.stringify({ services }) + "\n", { flag: "wx", mode: 0o600 });
    try {
      await compose(["pull", "--policy", "always", "api", "web"], { override });
      await compose(
        [
          "run",
          "--rm",
          "--no-deps",
          "-T",
          "--pull",
          "never",
          prod ? "migrate" : "setup",
          "bun",
          "packages/db/src/scripts/migrate.ts",
        ],
        { override },
      );
      replacing = true;
      await compose(
        [
          "up",
          "-d",
          "--no-deps",
          "--no-build",
          "--pull",
          "never",
          "--force-recreate",
          "api",
          ...(prod ? ["worker"] : []),
          "web",
        ],
        { override },
      );
      renameSync(override, target);
    } finally {
      rmSync(override, { force: true });
    }
  } catch (error) {
    if (replacing) throw error;
    throw new PreflightError("Docker release preparation failed", { cause: error });
  }
}

export async function backupDocker(env: Env): Promise<void> {
  const { compose } = installation(env);
  const dir = env.NILEO_UPDATE_BACKUP_DIR;
  if (!dir || !isAbsolute(dir)) throw new Error("Set an absolute NILEO_UPDATE_BACKUP_DIR");
  const config = JSON.parse(await compose(["config", "--format", "json", "api"]));
  const url = new URL(config.services.api.environment.DATABASE_URL);
  const database = url.pathname.slice(1);
  if (
    url.hostname !== "postgres" ||
    !["sob", "nileo"].includes(url.username) ||
    !/^[a-zA-Z0-9_-]+$/.test(database)
  )
    throw new Error("Expected a local Nileo PostgreSQL database");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `nileo-${Date.now()}-${crypto.randomUUID()}.dump`);
  const temp = path + ".partial";
  const exec = ["exec", "-T", "postgres"];
  const output = openSync(temp, "wx", 0o600);
  try {
    try {
      await compose([...exec, "pg_dump", "-Fc", "-U", url.username, "-d", database], { output });
    } finally {
      closeSync(output);
    }
    const input = openSync(temp, "r");
    try {
      await compose([...exec, "pg_restore", "--file=/dev/null"], { input });
    } finally {
      closeSync(input);
    }
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
