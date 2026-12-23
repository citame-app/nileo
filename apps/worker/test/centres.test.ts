import { expect, test } from "bun:test";
import { centres, appConfig } from "../src/centres";

const one = {
  id: "madrid",
  origin: "https://madrid.example",
  mode: "active" as const,
  generation: "initial",
};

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
  expect(() => appConfig(one, { ...values, BETTER_AUTH_SECRET_FILE: "key" })).toThrow();
});
