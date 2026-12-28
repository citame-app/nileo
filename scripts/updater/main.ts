import { Database } from "bun:sqlite";
import { isAbsolute } from "node:path";
import { revision, Controller, type State } from "./controller";
import { handler, latest, latestMain, readVersion } from "./server";
import { backupDocker, deployDocker } from "./docker";
import { deployProvider } from "./providers";

const env = process.env;
const provider = env.NILEO_UPDATE_PROVIDER ?? "";
const token = env.NILEO_UPDATE_TOKEN ?? "";
const file = env.NILEO_UPDATE_STATE ?? "";
const hook = env.NILEO_UPDATE_BACKUP_PROGRAM;
if (
  !["docker", "coolify", "dokploy", "portainer", "komodo", "cloudflare"].includes(provider) ||
  !/^[a-zA-Z0-9._~-]{32,256}$/.test(token) ||
  !isAbsolute(file) ||
  (hook && !isAbsolute(hook))
)
  throw Error("Check updater provider, token, state and backup path");
const probe = new URL(env.NILEO_UPDATE_READY_URL ?? "");
if (
  probe.username ||
  probe.password ||
  probe.search ||
  probe.hash ||
  !(
    probe.protocol === "https:" ||
    (probe.protocol === "http:" && ["127.0.0.1", "api"].includes(probe.hostname))
  )
)
  throw Error("Invalid readiness URL");
const current = (main = false) => readVersion(probe.href, fetch, main);
const db = new Database(file, { create: true });
db.exec(
  "PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS controller(id INTEGER PRIMARY KEY,scope TEXT NOT NULL,state TEXT NOT NULL); COMMIT",
);
const scope = provider + " " + probe.href;
const row = db.query("SELECT scope,state FROM controller WHERE id=1").get() as {
  scope: string;
  state: string;
} | null;
if (row && row.scope !== scope) throw Error("State belongs to another installation");
const initial: State | undefined = row ? JSON.parse(row.state) : undefined;
const controller = new Controller(
  {
    provider,
    current,
    latest,
    main: provider === "cloudflare" ? undefined : () => latestMain(),
    backup: hook
      ? async () => {
          const child = Bun.spawn([hook], {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            timeout: 900000,
          });
          if ((await child.exited) !== 0) throw Error("Backup failed");
        }
      : provider === "docker" && env.NILEO_UPDATE_BACKUP_DIR
        ? () => backupDocker(env)
        : undefined,
    deploy: (version) =>
      provider === "docker" ? deployDocker(env, version) : deployProvider(env, version),
    async verify(version) {
      const deadline = Date.now() + (provider === "cloudflare" ? 30 : 10) * 60000;
      do {
        if ((await current(revision(version)).catch(() => null)) === version) return true;
        await Bun.sleep(5000);
      } while (Date.now() < deadline);
      return false;
    },
    save(state) {
      db.run("INSERT OR REPLACE INTO controller VALUES(1,?,?)", [scope, JSON.stringify(state)]);
    },
  },
  initial,
);

const serve = handler(controller, token);
Bun.serve({
  hostname: env.NILEO_UPDATE_BIND ?? "127.0.0.1",
  port: Number(env.NILEO_UPDATE_PORT ?? 8788),
  maxRequestBodySize: 2048,
  idleTimeout: 30,
  fetch: serve,
});
let checked = -1;
function tick() {
  const now = new Date();
  const hour = Math.floor(now.getTime() / (controller.channel === "main" ? 300000 : 3600000));
  if (hour === checked) return;
  checked = hour;
  void controller.tick(now).catch(() => console.error("Update check failed"));
}
tick();
setInterval(tick, 60000);
