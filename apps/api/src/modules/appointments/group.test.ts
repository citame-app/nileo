import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { appointment, staffProfile } from "@sob/db";
import { sql } from "drizzle-orm";
import {
  actor,
  type Fixtures,
  json,
  MONDAY_0900,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { lockScheduling } from "../../tx";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let cookie: string;
beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "appointment_group" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  cookie = (await actor(t, "owner", "group@test.local")).cookie;
});

const request = () => ({
  id: crypto.randomUUID(),
  startsAt: MONDAY_0900,
  guests: [f.anaId, f.beaId].map((staffId, i) => ({
    staffId,
    serviceIds: [f.haircutId],
    client: { name: `Guest ${i}` },
  })),
});
const book = (body: unknown) => json(t.app, "/appointments/group", "POST", body, cookie);

test("concurrent group retries without guest ids create one appointment per guest", async () => {
  await t.db.update(staffProfile).set({ maxConcurrent: 2 });
  const body = request();
  let both!: Promise<Response[]>;
  await t.db.transaction(async (tx) => {
    await lockScheduling(tx);
    both = Promise.all([book(body), book(body)]);
    for (let i = 0; i < 200; i++) {
      const waiting = await t.db.execute(
        sql`select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'`,
      );
      if (waiting.length >= 2) return;
      await Bun.sleep(10);
    }
    throw new Error("Group requests did not reach the booking locks");
  });
  const responses = await both;
  expect(responses.map((r) => r.status)).toEqual([201, 201]);
  expect(await t.db.select().from(appointment)).toHaveLength(2);
});

test("reusing a group id with a changed guest conflicts", async () => {
  const body = request();
  const first = await book(body);
  expect(first.status, await first.clone().text()).toBe(201);
  expect((await book(body)).status).toBe(201);
  const changed = await book({
    ...body,
    guests: body.guests.map((g) => ({ ...g, client: { name: "Someone else" } })),
  });
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ error: { code: "booking_intent_conflict" } });
});
