import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { captureMail } from "./mail.mjs";
import { start, manifest as base, credentials } from "./runtime.mjs";

const client = process.argv[2];
assert(client === "desktop" || client === "web" || client === "load");
const generation = "worker-" + client;
const manifest = base.map((c) => ({ ...c, generation }));
const root = process.env.NILEO_TEST_ROOT;
const toolEnv = { PATH: process.env.PATH, TMPDIR: root, TEMP: root, TMP: root };
const persist = join(root, "state");
const secrets = structuredClone(credentials);
Object.assign(secrets.madrid, {
  OWNER_PASSWORD: process.env.NILEO_TEST_PASSWORD,
  BETTER_AUTH_SECRET: process.env.NILEO_TEST_SECRET,
  AUTH_REQUIRE_EMAIL_VERIFICATION: String(client === "web"),
  NOTIFY_EMAIL_PROVIDER: "resend",
  NOTIFY_EMAIL_FROM: "Nileo <mail@madrid.example>",
  RESEND_API_KEY: crypto.randomUUID(),
  METRICS_TOKEN: crypto.randomUUID(),
  RATE_LIMIT_GLOBAL_MAX: client === "load" ? "1000000" : "5000",
  SYNC_PULL_RATE_LIMIT_NETWORK_MAX: "5000",
  SYNC_PULL_RATE_LIMIT_ACCOUNT_MAX: "5000",
  RATE_LIMIT_AUTH_MAX: "1000",
  SYNC_STREAM_RATE_LIMIT_MAX: "500",
  RATE_LIMIT_OAUTH_MAX: "360",
  PAYMENT_PROVIDER: "redsys",
  REDSYS_ENVIRONMENT: "test",
  REDSYS_MERCHANT_CODE: "999008881",
  REDSYS_TERMINAL: "1",
  REDSYS_SECRET_KEY: "synthetic-local-redsys-test-key",
  REDSYS_BIZUM_ENABLED: "true",
});
const owner = secrets.madrid;
async function drainJobs(salon) {
  const deadline = Date.now() + 120_000;
  let idleSince;
  for (;;) {
    const response = await salon.request("/_nileo/metrics", {
      headers: { authorization: "Bearer " + owner.METRICS_TOKEN },
    });
    assert.equal(response.status, 200);
    const metrics = await response.text();
    assert.match(metrics, /^sob_job_handlers\{phase="dead"\} 0$/m);
    // A backlog can start its next alarm between two batches with zero running handlers.
    const next = Number(metrics.match(/^sob_next_alarm_timestamp_seconds ([\d.]+)$/m)?.[1]);
    assert.ok(Number.isFinite(next));
    const idle =
      /^sob_job_handlers\{phase="running"\} 0$/m.test(metrics) &&
      /^sob_reminders_due 0$/m.test(metrics);
    if (idle && (!next || next * 1000 > Date.now() + 1000)) {
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= 500) return;
    } else idleSince = undefined;
    assert(Date.now() < deadline, "Jobs still running before export");
    await delay(100);
  }
}

const webSuites = [
  "account",
  "account-security",
  "accounting",
  "admin-access",
  "admin-calendar",
  "admin-sections",
  "app-authorization",
  "auth",
  "booking",
  "client-controls",
  "commerce",
  "console",
  "gift-cards",
  "inventory",
  "inventory-numbering",
  "marketing-email-preview",
  "notifications",
  "oauth-consent",
  "passes",
  "preferences",
  "staff-access",
  "themes",
  "whatsapp-navigation",
];

async function maintenance(callback) {
  const runtime = start({
    persist,
    secrets,
    centres: manifest.map((c) => ({ ...c, mode: "maintenance" })),
  });
  try {
    const url = await runtime.localOperator("madrid");
    await callback(async (...args) => {
      const result = await promisify(execFile)(
        "bun",
        ["--no-env-file", "src/transfer/operator.ts", ...args],
        {
          env: {
            ...toolEnv,
            NILEO_TRANSFER_TOKEN: owner.TRANSFER_TOKEN,
            NILEO_TRANSFER_GENERATION: generation,
            NILEO_TRANSFER_URL: url,
            NILEO_TRANSFER_KEY: process.env.NILEO_TRANSFER_KEY,
            NILEO_TRANSFER_SALON_ID: "madrid",
          },
          timeout: 90000,
        },
      );
      return JSON.parse(result.stdout);
    });
  } finally {
    await runtime.mf.dispose();
  }
}
await maintenance(async (run) => {
  const snapshot = await run("import-worker", join(root, "origin.nileo"));
  assert.equal((await run("release-worker", snapshot.id, snapshot.digest)).phase, "idle");
});
const mail = client === "web" ? await captureMail() : undefined;
const mailKeys = new Set();
let attempts = 0;
const active = start({
  persist,
  secrets,
  centres: manifest,
  assets: client === "web",
  images: true,
  outboundService: async (req) => {
    if (req.method === "POST" && req.url === "https://api.resend.com/emails") {
      const id = crypto.randomUUID();
      if (client === "load") {
        attempts++;
        const key = req.headers.get("idempotency-key");
        if (key) mailKeys.add(key);
      }
      mail?.receive(await req.json(), id);
      return Response.json({ id });
    }
    return new Response(null, { status: 502 });
  },
});
function launchClient(url) {
  if (client === "load")
    return spawn(
      "bun",
      ["--no-env-file", "../../k6/chaos.ts", "--worker-report", join(root, "refused.json")],
      {
        stdio: "inherit",
        timeout: 180000,
        env: {
          ...toolEnv,
          K6_EMAIL: owner.OWNER_EMAIL,
          K6_PASSWORD: owner.OWNER_PASSWORD,
          BASE_URL: url,
          API_PREFIX: "/api",
          DAYS: "60",
        },
      },
    );
  if (client === "web")
    return spawn(
      process.execPath,
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        ...webSuites.map((name) => `e2e/${name}.spec.ts`),
        "--output=../worker/dist/web-results",
        "--retries=0",
        ...process.argv.slice(3),
        "--reporter=list",
      ],
      {
        cwd: new URL("../../web/", import.meta.url),
        env: {
          ...toolEnv,
          HOME: process.env.HOME,
          PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
          E2E_BASE_URL: url,
          E2E_MAILPIT_URL: mail.url,
          E2E_AUTH_SECRET: owner.BETTER_AUTH_SECRET,
          E2E_OWNER_EMAIL: owner.OWNER_EMAIL,
          E2E_OWNER_PASSWORD: owner.OWNER_PASSWORD,
        },
        stdio: "inherit",
        timeout: 900000,
      },
    );
  return spawn(
    "cargo",
    [
      "test",
      "-p",
      "sob-core",
      "--test",
      "headless_sync",
      "--locked",
      "--",
      "--ignored",
      "--test-threads=1",
    ],
    {
      cwd: new URL("../../desktop/", import.meta.url),
      env: {
        ...process.env,
        NILEO_TRANSFER_KEY: "",
        SOB_TEST_API_URL: url,
        SOB_TEST_REST_PREFIX: "/api",
        SOB_TEST_MANAGED_REVIEW: "0198f5a0-7b1c-7000-8000-00000000a103",
        SOB_TEST_REVIEW_APPOINTMENT: "0198f5a0-7b1c-7000-8000-00000000a102",
        SOB_TEST_IMPORTED_WAITLIST: "0198f5a0-7b1c-7000-8000-00000000c001",
        SOB_TEST_INVENTORY_PRODUCT: "0198f5a0-7b1c-7000-8000-00000000b001",
        SOB_TEST_UNLINKED_ACCOUNT_EMAIL: "smoke-role-review@example.test",
        SOB_TEST_EMAIL: owner.OWNER_EMAIL,
        SOB_TEST_PASSWORD: owner.OWNER_PASSWORD,
      },
      stdio: "inherit",
      timeout: 600000,
    },
  );
}
try {
  const url = await active.loopback("madrid");
  assert.equal((await fetch(url + "/api/ready")).status, 200);
  const child = launchClient(url);
  assert.equal(
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    }),
    0,
  );
  await drainJobs(active.centre("madrid"));
  if (client === "load") {
    assert.ok(attempts > 0);
    assert.equal(mailKeys.size, attempts, "Repeated or missing email idempotency key");
    console.log("Distinct synthetic email requests", attempts);
  }
} finally {
  mail?.close();
  await active.mf.dispose();
}
await maintenance(async (run) => {
  const exported = await run("export-worker", join(root, "return.nileo"));
  assert.ok(exported.rows > 0);
});
