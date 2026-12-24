import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { centres, appConfig, settings } from "../src/centres";
import { validateDeployment } from "../scripts/check-config";

const one = {
  id: "madrid",
  origin: "https://madrid.example",
  mode: "active" as const,
  generation: "initial",
};

test("pack only publishes a validated private secrets file and never overwrites it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nileo-config-"));
  const source = join(dir, "centres.json");
  const target = join(dir, "secrets.json");
  const example = await Bun.file(new URL("../examples/centres.json", import.meta.url)).json();
  const values = example.CENTRE_MADRID;
  const run = (...args: string[]) => {
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", "scripts/check-config.ts", ...args],
      {
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.stdout.toString() + result.stderr.toString()).not.toContain(
      values.OWNER_PASSWORD,
    );
    return result.exitCode;
  };
  try {
    values.OWNER_PASSWORD = crypto.randomUUID();
    await writeFile(source, JSON.stringify(example), { mode: 0o600 });
    expect(run("--pack", source, target)).toBe(1);
    expect(await Bun.file(target).exists()).toBeFalse();
    values.BETTER_AUTH_SECRET = crypto.randomUUID();
    values.RESEND_API_KEY = crypto.randomUUID();
    await writeFile(source, JSON.stringify(example));
    expect(run("--pack", source, target)).toBe(0);
    expect((await stat(target)).mode & 0o077).toBe(0);
    const packed = await Bun.file(target).json();
    expect(JSON.parse(packed.NILEO_CENTRES)).toEqual(example.NILEO_CENTRES);
    expect(JSON.parse(packed.CENTRE_MADRID)).toEqual(values);
    expect(run(target)).toBe(0);
    values.SALON_NAME = "Otro";
    await writeFile(source, JSON.stringify(example));
    expect(run("--pack", source, target)).toBe(1);
    expect(await Bun.file(target).json()).toEqual(packed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only canonical HTTPS origins and loopback are accepted", () => {
  for (const origin of [
    "http://madrid.example",
    "https://madrid.example/extra",
    "https://user@madrid.example",
    "https://madrid.example/",
    "null",
    "https://madrid.example?redirect=1",
  ])
    expect(() => centres(JSON.stringify([{ ...one, origin }]))).toThrow();
  expect(centres(JSON.stringify([one]))).toEqual([one]);
  expect(centres(JSON.stringify([{ ...one, origin: "http://localhost:8787" }]))).toHaveLength(1);
});

test("one stable ID per origin, no accidental aliases", () => {
  for (const other of [
    { ...one, origin: "https://second.example" },
    { ...one, id: "second" },
    { ...one, id: "MADRID" },
  ])
    expect(() => centres(JSON.stringify([one, other]))).toThrow();
});

test("the manifest determines the auth origin and sync generation", () => {
  const values = {
    BETTER_AUTH_SECRET: "a".repeat(48),
    AUTH_REQUIRE_EMAIL_VERIFICATION: "false",
    BETTER_AUTH_URL: "https://other.example",
    SYNC_REPLICA_GENERATION: "stale",
  };
  const config = appConfig(one, values);
  expect(config.auth.baseURL).toBe(one.origin);
  expect(config.syncReplicaGeneration).toBe(one.generation);
  expect(config.notifications.workerEnabled).toBeTrue();
  expect(config.initialSalon).toEqual({ name: "Nileo", timezone: "Europe/Madrid" });
  expect(() => appConfig(one, { ...values, BETTER_AUTH_SECRET_FILE: "key" })).toThrow();
});

test("Worker settings reject unknown options, server credentials, private hooks and invalid fiscal modes", () => {
  const defaults = { BETTER_AUTH_SECRET: "a".repeat(48), AUTH_REQUIRE_EMAIL_VERIFICATION: "false" };
  const options: Record<string, string>[] = [
    { DATABASE_URL: "postgres://disabled" },
    { VALKEY_URL: "" },
    { NILEO_LOCAL_SIGNNG: "true" },
    { NILEO_LOCAL_SIGNING: "yes" },
    { NILEO_SPFE: "production" },
    { NILEO_SIMPLIFIED_LIMIT_EUR: "1000" },
    { NOTIFY_EMAIL_PROVIDER: "smtp", SMTP_URL: "smtp://localhost" },
    { APNS_KEY: "/etc/key" },
    { FCM_SERVICE_ACCOUNT: "/etc/service" },
    { PAYMENT_HOOKS_ALLOW_PRIVATE: "1" },
    { HTTP_MAX_BODY_BYTES: "20000000" },
    { METRICS_TOKEN: "short" },
    { METRICS_TOKEN: " not-an-http-credential " },
  ];
  for (const option of options) expect(() => appConfig(one, { ...defaults, ...option })).toThrow();
});

test("operator and application secrets must be independent across salons", () => {
  const two = { ...one, id: "zaragoza", origin: "https://zaragoza.example" };
  const A = crypto.randomUUID(),
    B = crypto.randomUUID();
  const env = {
    NILEO_CENTRES: JSON.stringify([one, two]),
    CENTRE_MADRID: JSON.stringify({ BETTER_AUTH_SECRET: A, TRANSFER_TOKEN: B }),
    CENTRE_ZARAGOZA: JSON.stringify({ TRANSFER_TOKEN: A }),
  };
  expect(() => settings(env, one)).toThrow();
  expect(() => settings(env, two)).toThrow();
  env.CENTRE_ZARAGOZA = JSON.stringify({ METRICS_TOKEN: B });
  expect(() => settings(env, one)).toThrow();
  expect(() => settings(env, two)).toThrow();
  env.CENTRE_ZARAGOZA = JSON.stringify({ BETTER_AUTH_SECRET: crypto.randomUUID() });
  expect(settings(env, one).BETTER_AUTH_SECRET).toBe(A);
  env.CENTRE_MADRID = JSON.stringify({ BETTER_AUTH_SECRET: B, TRANSFER_TOKEN: B });
  expect(() => settings(env, one)).toThrow();
  env.CENTRE_MADRID = JSON.stringify({ BETTER_AUTH_SECRET: A, METRICS_TOKEN: A });
  expect(() => settings(env, one)).toThrow();
  env.CENTRE_MADRID = "{";
  expect(() => settings(env, one)).toThrow();
  expect(settings(env, two).BETTER_AUTH_SECRET).toBeDefined();
});

test("preflight checks secret JSON, byte limits, operator access and private assets offline", async () => {
  const deployment = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).json();
  const secret = {
    BETTER_AUTH_SECRET: crypto.randomUUID(),
    AUTH_REQUIRE_EMAIL_VERIFICATION: "false",
  };
  const env = {
    NILEO_CENTRES: JSON.stringify([one]),
    CENTRE_MADRID: JSON.stringify(secret),
  };
  const check = (bindings = env, config = deployment) => validateDeployment(bindings, config, ".");
  expect(await check()).toBe(1);
  await expect(check(env, { ...deployment, preview_urls: true })).rejects.toThrow();
  for (const patch of [
    { compatibility_flags: ["nodejs_compat"] },
    { images: {} },
    { migrations: [{ tag: "v1", new_classes: ["Salon"] }] },
    {
      durable_objects: {
        bindings: [{ name: "SALONS", class_name: "Salon", script_name: "other" }],
      },
    },
  ])
    await expect(check(env, { ...deployment, ...patch })).rejects.toThrow();
  await expect(
    check(env, { ...deployment, assets: { ...deployment.assets, run_worker_first: false } }),
  ).rejects.toThrow();
  for (const option of [
    { OWNER_EMAIL: "owner@example.com" },
    { SALON_TIMEZONE: "Madrid" },
    { SALON_TIMEZONE: "" },
    { SALON_NAME: "" },
    { SALON_NAME: "  " },
    { SALON_NAME: "North\0West" },
    { SALON_NAME: "a".repeat(121) },
    { SALON_NAME: "á".repeat(3000) },
    { NILEO_DECLARATION_PDF: "/_nileo/fiscal/other.pdf" },
    { NILEO_VERIFACTU: "test" },
  ])
    await expect(
      check({ ...env, CENTRE_MADRID: JSON.stringify({ ...secret, ...option }) }),
    ).rejects.toThrow();
  const idle = { ...env, NILEO_CENTRES: JSON.stringify([{ ...one, mode: "maintenance" }]) };
  await expect(check(idle)).rejects.toThrow();
  expect(
    await check({
      ...idle,
      CENTRE_MADRID: JSON.stringify({ TRANSFER_TOKEN: crypto.randomUUID() }),
    }),
  ).toBe(1);
});

test("updates require a dedicated active Worker", () => {
  const values = {
    NILEO_UPDATE_URL: "https://updater.example/updates",
    NILEO_UPDATE_TOKEN: crypto.randomUUID(),
  };
  const select = (list: unknown[]) =>
    settings({ NILEO_CENTRES: JSON.stringify(list), CENTRE_MADRID: JSON.stringify(values) }, one);
  expect(select([one])).toEqual(values);
  expect(() => select([one, { ...one, id: "other", origin: "https://other.example" }])).toThrow();
  expect(() => select([{ ...one, mode: "maintenance" }])).toThrow();
  const maintenance = { ...one, mode: "maintenance" as const };
  const creds = { ...values, TRANSFER_TOKEN: crypto.randomUUID() };
  expect(
    settings(
      { NILEO_CENTRES: JSON.stringify([maintenance]), CENTRE_MADRID: JSON.stringify(creds) },
      maintenance,
    ),
  ).toEqual({ TRANSFER_TOKEN: creds.TRANSFER_TOKEN });
});
