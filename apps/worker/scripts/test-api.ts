import { resolve } from "node:path";

// Run the actual API assertions with the Worker adapter. PG-only tests still
// run in full in the normal test job. workerd tests race whole HTTP requests.
const postgresOnly = [
  // PostgreSQL session state, roles, system views and upgrade scripts.
  "loads the principal once on the account and appointment routes",
  "upgrade backfills open receipt attribution and allocations without changing historical totals",
  "only the owner can advance reviewed numbering, and new documents keep their allocated numbers",
  "document numbering exposes narrow runtime grants and rolls back with its transaction",
  "worker readiness is private and fails when its database is unavailable",
  "worker readiness rejects a role that can connect but cannot update queues",
  "ledger pages and CSV exclude both later and earlier-started transactions that commit after opening",
  "the idempotent CLI finishes authentication initialization before closing its database",
  "exposes HTTP, booking, sync, notification, database and valkey series",
  // Assertions on blocked PostgreSQL sessions and advisory locks.
  "concurrent group retries without guest ids create one appointment per guest",
  "capacity changes serialize with direct calendar writers before inspecting allocations",
  "raw SQL capacity changes obey the same calendar lock as allocation triggers",
  "the quote is checked again after waiting for a concurrent catalog writer",
  "Desktop commits only the reviewed itinerary and never leaves a partially booked visit",
  "a queued publication cannot use management rights revoked before its transaction runs",
  "a queued team response cannot retain another client's write access after demotion",
  "forms are checked again after waiting for publication and a rejected walk-in leaves no records",
  "a desktop booking without forms rechecks calendar permissions inside the scheduling lock",
  "opposite raw receipt-first merges serialize without a cycle or a deadlock",
  "a booking queued behind an identity link cannot commit under the now-stale source profile",
  "new retail receipts preserve inventory-before-client locking under contention",
  "concurrent corrections cannot exceed the invoiced amount",
  "concurrent zone additions share the final place",
  "SMS opt-out during preparation prevents dispatch",
  "test-email quota counts SMTP claims and permits replays after exhaustion",
  "a draft edit in flight invalidates the reviewed test before the SMTP claim",
  "a queued moderator loses write access if demoted before acquiring the review lock",
  "a queued manager cannot create a combination after losing catalog access",
  "a rejected mutation keeps ownership of its ID until both deliveries can read the receipt",
  "offer deadline is enforced after waiting for the offer lock",
  "does not deliver an email withdrawn while preparation is in flight",
  "honors consent withdrawn while dispatch waits for the sender lock",
  "appointment payments wait for resource reconfiguration before changing the receipt",
  "a legacy demotion rechecks bookings after a previously inactive calendar reopens",
];

const root = resolve(import.meta.dir, "../../..");
const files: string[] = [];
const matched = new Set<string>();
for (const path of new Bun.Glob("apps/api/src/**/*.test.ts").scanSync({ cwd: root })) {
  // Process lifecycle and PostgreSQL advisory lock harnesses require a Bun server.
  if (
    path.endsWith("/shutdown.test.ts") ||
    /\/appointments\/(activation-race|busy|catalog-race)\.test\.ts$/.test(path)
  )
    continue;
  // Restoring an external Booksy export into a quarantined PG review database
  // is an operator workflow. The stock and waitlist checks run on either store.
  if (path.includes("/booksy-transfer/") && !/\/(stock|waitlist)-check\.test\.ts$/.test(path))
    continue;
  const source = await Bun.file(resolve(root, path)).text();
  if (!/setupApiTest|createTestDatabase/.test(source)) continue;
  for (const name of postgresOnly) if (source.includes(name)) matched.add(name);
  files.push(path);
}
for (const name of postgresOnly) {
  if (!matched.has(name)) throw new Error("Outdated PostgreSQL test exclusion: " + name);
}
const alternatives = postgresOnly
  .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");
const suite = Bun.spawn(
  [
    process.execPath,
    "test",
    "--no-env-file",
    "--preload",
    "./apps/worker/test/sqlite-api.preload.ts",
    "--timeout",
    "20000",
    "-t",
    "^(?!.*(?:" + alternatives + ")$)",
    ...files.sort(),
  ],
  {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      VALKEY_URL: process.env.VALKEY_URL,
      DATABASE_URL: "postgres://disabled@127.0.0.1:1/disabled",
    },
    stdout: "inherit",
    stderr: "inherit",
  },
);
process.exitCode = await suite.exited;
