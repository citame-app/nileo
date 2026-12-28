import { test, expect } from "bun:test";
import { Controller } from "./controller";
import { handler, readVersion, latest } from "./server";
const token = "n".repeat(48);
test("API requires controller token, rejects injected inputs and stale releases", async () => {
  const c = new Controller({
    current: async () => "1.0.0",
    latest: async () => "1.0.1",
    deploy: async () => {},
    provider: "coolify",
    verify: async () => true,
    save: () => {},
  });
  await c.check();
  const send = (body?: unknown, auth = token) =>
    handler(
      c,
      token,
    )(
      new Request("http://localhost/updates", {
        method: body ? "POST" : "GET",
        headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect((await send(undefined, "bad")).status).toBe(401);
  expect(
    (await send({ action: "install", version: "1.0.1", backup: false, url: "https://bad" })).status,
  ).toBe(400);
  expect((await send({ action: "install", version: "1.0.2", backup: false })).status).toBe(409);
  expect((await send({ action: "schedule", automatic: true, hour: 3 })).status).toBe(409);
  expect((await send({ action: "install", version: "1.0.1", backup: false })).status).toBe(202);
  expect((await send()).headers.get("cache-control")).toBe("no-store");
});
test("only a healthy instance with a valid version and an official release counts", async () => {
  const url = "https://nileo.example/api/ready";
  const res = (status: number, version: string) => async () =>
    new Response('{"status":"ready"}', { status, headers: { "x-nileo-version": version } });
  expect(await readVersion(url, res(200, "1.0.0"))).toBe("1.0.0");
  await expect(readVersion(url, res(503, "1.0.0"))).rejects.toThrow();
  await expect(readVersion(url, res(200, "main"))).rejects.toThrow();
  expect(await latest(res(404, ""))).toBeNull();
  await expect(latest(res(403, ""))).rejects.toThrow();
});

test("main only accepts the current upstream push after publication succeeds", async () => {
  const { latestMain } = await import("./server");
  const sha = "a".repeat(40);
  const run = {
    head_sha: sha,
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "success",
    path: ".github/workflows/publish.yml",
    head_repository: { full_name: "citame-app/nileo" },
  };
  const get = async (url: string) =>
    Response.json(url.includes("/actions/") ? { workflow_runs: [run] } : { sha });
  expect(await latestMain(get)).toBe("sha-" + sha);
  run.conclusion = "failure";
  expect(await latestMain(get)).toBeNull();
  run.conclusion = "success";
  run.head_sha = "b".repeat(40);
  expect(await latestMain(get)).toBeNull();
});

test("main verifies exact builds, while stable uses the package version", async () => {
  const sha = "c".repeat(40);
  const ready = async () =>
    Response.json(
      { status: "ready" },
      { headers: { "x-nileo-version": "0.1.0", "x-nileo-revision": sha } },
    );
  expect(await readVersion("http://api/ready", ready, true)).toBe("sha-" + sha);
  expect(await readVersion("http://api/ready", ready)).toBe("0.1.0");
});
