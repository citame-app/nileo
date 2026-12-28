import { expect, test } from "bun:test";
import { Controller, newer, releaseVersion, type State } from "./controller";

function fixture() {
  let state: State | undefined;
  let installed = "1.0.0";
  const calls: string[] = [];
  const ops = {
    provider: "docker",
    current: async () => installed,
    latest: async () => "1.1.0",
    backup: async () => {
      calls.push("backup");
    },
    deploy: async (v: string) => {
      calls.push(v);
      installed = v;
    },
    verify: async (v: string) => installed === v,
    save: (s: State) => {
      state = structuredClone(s);
    },
  };
  return { ops, calls, open: () => new Controller(ops, state) };
}
test("only newer canonical stable releases from the official repository qualify", () => {
  expect(newer("1.10.0", "1.9.9")).toBe(true);
  expect(newer("1.2.0", "1.2.0")).toBe(false);
  const release = {
    draft: false,
    prerelease: false,
    tag_name: "v1.2.3",
    html_url: "https://github.com/citame-app/nileo/releases/tag/v1.2.3",
  };
  expect(releaseVersion(release)).toBe("1.2.3");
  for (const change of [
    { draft: true },
    { prerelease: true },
    { tag_name: "v1.2.3-beta" },
    { html_url: "https://example.org" },
  ])
    expect(() => releaseVersion({ ...release, ...change })).toThrow();
});
test("manual by default, blocks stale and simultaneous installs and verifies before success", async () => {
  const f = fixture(),
    c = f.open();
  await c.tick(new Date("2026-01-01T04:00Z"));
  expect(f.calls).toEqual([]);
  expect(c.status().automatic).toBe(false);
  expect(() => c.install("1.2.0", true)).toThrow();
  const install = c.install("1.1.0", true);
  expect(() => c.install("1.1.0", true)).toThrow();
  await install;
  expect(f.calls).toEqual(["backup", "1.1.0"]);
  expect(c.status()).toMatchObject({ phase: "complete", current: "1.1.0", latest: null });
});
test("never deploys after a backup failure", async () => {
  const f = fixture();
  f.ops.backup = async () => {
    throw Error("secret");
  };
  const c = f.open();
  await c.check();
  await c.install("1.1.0", true);
  expect(f.calls).toEqual([]);
  expect(c.status().phase).toBe("failed");
  expect(JSON.stringify(c.status())).not.toContain("secret");
});
test("failed readiness returns to previous release, schedule runs once per UTC day across restarts", async () => {
  const f = fixture();
  f.ops.verify = async (v) => v === "1.0.0";
  const c = f.open();
  await c.check();
  c.schedule(true, 3);
  const now = new Date("2026-01-01T03:00Z");
  await c.tick(now);
  await f.open().tick(now);
  expect(f.calls).toEqual(["backup", "1.1.0", "1.0.0"]);
  expect(c.status().phase).toBe("failed");
});
test("an interrupted job is reconciled, never dispatched twice", async () => {
  const f = fixture(),
    c = f.open();
  await c.check();
  let resume!: () => void;
  const deploy = f.ops.deploy;
  f.ops.deploy = async (v) => {
    await new Promise<void>((r) => {
      resume = r;
    });
    await deploy(v);
  };
  const pending = c.install("1.1.0", false);
  await Bun.sleep(0);
  const next = f.open();
  await next.check();
  expect(next.status().phase).toBe("failed");
  expect(f.calls).toEqual([]);
  resume();
  await pending;
});

test("failed release lookup preserves installed version for the owner panel", async () => {
  const f = fixture();
  f.ops.latest = async () => {
    throw Error("offline");
  };
  const c = f.open();
  await c.check();
  expect(c.status()).toMatchObject({ current: "1.0.0", error: "check" });
});
test("an accepted async deployment that never switched versions is not a verified rollback", async () => {
  const f = fixture();
  f.ops.provider = "cloudflare";
  f.ops.deploy = async (v) => {
    f.calls.push(v);
  };
  const c = f.open();
  await c.check();
  await c.install("1.1.0", true);
  expect(c.status().error).toBe("unconfirmed");
  expect(f.calls).toEqual(["backup", "1.1.0"]);
});

test("main applies a tested SHA once without waiting for the daily window and survives restart", async () => {
  const { ops, calls, open } = fixture();
  const sha = "sha-" + "e".repeat(40);
  Object.assign(ops, { main: async () => sha });
  const c = open();
  c.schedule(true, 3, "main");
  await c.tick(new Date("2026-01-01T10:00Z"));
  const next = open();
  await next.tick(new Date("2026-01-01T10:05Z"));
  expect(calls).toEqual(["backup", sha]);
  expect(next.status().channel).toBe("main");
  next.schedule(false, 3, "manual");
  await next.tick(new Date("2026-01-02T03:00Z"));
  expect(calls).toHaveLength(2);
});
