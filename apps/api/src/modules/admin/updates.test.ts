import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { version } from "../../../package.json";
import { actor, type ApiTest, setupApiTest } from "../../../test/helpers";
import { loadConfig } from "../../config";

const token = crypto.randomUUID();
const endpoint = "https://updater.example/updates";
const env = { NILEO_UPDATE_URL: endpoint, NILEO_UPDATE_TOKEN: token };
const status = {
  enabled: true,
  provider: "docker",
  current: "1.2.3",
  latest: "1.2.4",
  phase: "available",
  automatic: false,
  hour: 3,
  backup: true,
  error: null,
};
const path = "/admin/updates";
let t: ApiTest;
let cookie: string;
beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "updates", env });
  await t.reset();
  cookie = (await actor(t, "owner", "owner@example.com")).cookie;
});
afterAll(async () => {
  await t.close();
});

function post(body: unknown, origin = "http://localhost:3000") {
  return t.app.request(path, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("readiness identifies the deployed package", async () => {
  const ready = await t.app.request("/ready");
  expect(ready.headers.get("x-nileo-version")).toBe(version);
});

test("only owner browser sessions may contact the updater", async () => {
  const staff = await actor(t, "staff", "staff@example.com");
  expect((await t.app.request(path)).status).toBe(401);
  expect((await t.app.request(path, { headers: { cookie: staff.cookie } })).status).toBe(403);
  for (const origin of ["https://attacker.example", ""])
    expect((await post({ action: "check" }, origin)).status).toBe(403);
});

test("unconfigured installations report disabled", async () => {
  const disabled = await setupApiTest({ dbSuffix: "updates_off" });
  try {
    await disabled.reset();
    const owner = await actor(disabled, "owner", "disabled@example.com");
    expect(
      await (await disabled.app.request(path, { headers: { cookie: owner.cookie } })).json(),
    ).toEqual({ enabled: false });
  } finally {
    await disabled.close();
  }
});

test("updater credentials require a fixed secure endpoint", () => {
  const config = (url: string, key: string = token) =>
    loadConfig({
      BETTER_AUTH_SECRET: crypto.randomUUID(),
      NILEO_UPDATE_URL: url,
      NILEO_UPDATE_TOKEN: key,
    });
  for (const url of [
    "http://evil.example/updates",
    "https://user@host/updates",
    endpoint + "?secret",
    endpoint + "/other",
    "",
  ])
    expect(() => config(url)).toThrow();
  expect(() => config(endpoint, "short")).toThrow();
  for (const host of ["updater", "127.0.0.1"])
    expect(() => config("http://" + host + ":8788/updates")).not.toThrow();
});

test("validated actions reach only the configured endpoint", async () => {
  const remote = spyOn(globalThis, "fetch");
  try {
    for (const invalid of [
      { action: "install", version: "v1.2.3", backup: true },
      { action: "schedule", automatic: true, hour: 24 },
      { action: "schedule", automatic: true, hour: 3, channel: "untrusted" },
      { action: "check", url: endpoint },
    ])
      expect((await post(invalid)).status).toBe(400);
    expect(remote).not.toHaveBeenCalled();
    for (const body of [
      undefined,
      { action: "check" },
      { action: "install", version: "1.2.4", backup: true },
      { action: "schedule", automatic: true, hour: 0 },
      { action: "schedule", automatic: true, hour: 3, channel: "main" },
    ]) {
      remote.mockResolvedValueOnce(Response.json({ ...status, secret: token }));
      const response = await (body ? post(body) : t.app.request(path, { headers: { cookie } }));
      expect(await response.json()).toEqual(status);
      const [url, init] = remote.mock.calls.at(-1)!;
      expect(String(url)).toBe(endpoint);
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeDefined();
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
      expect(init?.body).toBe(JSON.stringify(body));
    }
  } finally {
    remote.mockRestore();
  }
});

test("suppress malformed responses and upstream secrets", async () => {
  const remote = spyOn(globalThis, "fetch");
  try {
    for (const response of [
      Response.json({ ...status, error: token }),
      Response.json({ ...status, current: "bad" }),
      new Response(token, { status: 401 }),
      Response.redirect(endpoint),
    ]) {
      remote.mockResolvedValueOnce(response);
      const result = await post({ action: "check" });
      expect(result.status).toBe(502);
      expect(await result.text()).not.toContain(token);
    }
  } finally {
    remote.mockRestore();
  }
});
