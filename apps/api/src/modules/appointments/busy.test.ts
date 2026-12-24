import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { errorResponseSchema } from "@sob/contracts";
import { appointment } from "@sob/db";
import { SQL } from "bun";
import { count } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  MONDAY_0900,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;

beforeAll(async () => {
  // A short lock wait, read once when the pool is created, so the test does not sit for 5 s.
  const previous = process.env.DB_LOCK_TIMEOUT_MS;
  process.env.DB_LOCK_TIMEOUT_MS = "300";
  try {
    t = await setupApiTest({ dbSuffix: "busy" });
  } finally {
    if (previous === undefined) delete process.env.DB_LOCK_TIMEOUT_MS;
    else process.env.DB_LOCK_TIMEOUT_MS = previous;
  }
  await t.reset();
  f = await seedFixtures(t.db);
  owner = await actor(t, "owner", "owner@example.com");
}, 120_000);
afterAll(async () => {
  await t.close();
});

describe("a booking that cannot get the scheduling lock in time", () => {
  test("answers 503 busy with Retry-After and writes nothing", async () => {
    // Another transaction (a slow disk, a burst of bookings) is holding the salon's scheduling lock.
    const holder = new SQL(t.url, { max: 1 });
    const reserved = await holder.reserve();
    try {
      await reserved`select pg_advisory_lock(hashtextextended('sob-scheduling-capacity-v1',0))`;
      const res = await json(
        t.app,
        "/appointments",
        "POST",
        {
          staffId: f.anaId,
          serviceIds: [f.haircutId],
          startsAt: MONDAY_0900,
          clientId: f.clientId,
        },
        owner.cookie,
      );
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("1");
      expect(errorResponseSchema.parse(await res.json()).error.code).toBe("busy");
      const [row] = await t.db.select({ n: count() }).from(appointment);
      expect(row?.n).toBe(0);
    } finally {
      await reserved`select pg_advisory_unlock_all()`;
      reserved.release();
      await holder.close();
    }
    // Once the lock is free the same request books normally.
    const again = await json(
      t.app,
      "/appointments",
      "POST",
      { staffId: f.anaId, serviceIds: [f.haircutId], startsAt: MONDAY_0900, clientId: f.clientId },
      owner.cookie,
    );
    expect(again.status).toBe(201);
  });
});
