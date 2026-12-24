import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { accountEmailOutbox, clientProfile, syncChange, user } from "@sob/db";
import { and, eq } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  NOW,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";

let clock = NOW.getTime();
let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let pro: Actor;
let client: Actor;
let other: Actor;
const call = (who: Actor, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who.cookie);
const send = (who: Actor, path: string, body: string) =>
  call(who, path, "POST", { body, idempotencyKey: crypto.randomUUID() });

beforeAll(async () => {
  // Every request sees a later instant, as real clocks do.
  t = await setupApiTest({
    dbSuffix: "messages",
    deps: {
      now: () => {
        clock += 1000;
        return new Date(clock);
      },
    },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  [owner, pro, client, other] = await Promise.all([
    actor(t, "owner", "msg-owner@test.local"),
    actor(t, "staff", "msg-pro@test.local", { staffProfileId: f.anaId }),
    actor(t, "client", "msg-client@test.local"),
    actor(t, "client", "msg-other@test.local"),
  ]);
  await t.db.update(user).set({ emailVerified: true }).where(eq(user.id, owner.userId));
});

test("a client writes, the team answers, and each side sees what is unread", async () => {
  const first = await send(client, "/me/messages", "¿Tenéis hueco el sábado?");
  expect(first.status, await first.clone().text()).toBe(201);
  expect(await first.json()).toMatchObject({ messages: [{ author: "client" }], unread: 0 });

  const threads = (await (await call(pro, "/admin/messages")).json()) as {
    threads: { clientId: string; unread: number; preview: string }[];
    unreadThreads: number;
  };
  expect(threads.unreadThreads).toBe(1);
  expect(threads.threads).toEqual([
    expect.objectContaining({
      clientId: client.clientId,
      unread: 1,
      preview: "¿Tenéis hueco el sábado?",
    }),
  ]);
  const read = await call(pro, `/admin/messages/${client.clientId}/read`, "POST");
  expect(await read.json()).toMatchObject({ unread: 0 });

  const answer = await send(pro, `/admin/messages/${client.clientId}`, "Sí, a las 11:00.");
  expect(answer.status, await answer.clone().text()).toBe(201);
  const mine = (await (await call(client, "/me/messages")).json()) as {
    messages: { author: string; staffName: string | null; body: string }[];
    unread: number;
  };
  expect(mine.unread).toBe(1);
  expect(mine.messages.map((m) => m.author)).toEqual(["client", "staff"]);
  expect(mine.messages[1]?.staffName).toBe("Ana");
  expect(await (await call(client, "/me/messages/read", "POST")).json()).toMatchObject({
    unread: 0,
  });

  const [live] = await t.db
    .select()
    .from(syncChange)
    .where(and(eq(syncChange.entity, "live_view"), eq(syncChange.rowId, "messages")));
  expect(live).toBeDefined();
});

test("the team's thread carries the client's name and pages back with before", async () => {
  const clientId = client.clientId as string;
  for (let i = 1; i <= 52; i++) {
    expect((await send(client, "/me/messages", `Mensaje ${i}`)).status).toBe(201);
  }
  const [profile] = await t.db
    .select({ name: clientProfile.name })
    .from(clientProfile)
    .where(eq(clientProfile.id, clientId));
  type Page = {
    messages: { id: string; body: string }[];
    hasEarlier: boolean;
    clientName?: string;
  };
  const latest = (await (await call(pro, `/admin/messages/${clientId}`)).json()) as Page;
  expect(latest.clientName).toBe(profile?.name as string);
  expect(latest.messages).toHaveLength(50);
  expect(latest.hasEarlier).toBe(true);
  expect(latest.messages[0]?.body).toBe("Mensaje 3");

  const before = latest.messages[0]?.id as string;
  const older = (await (
    await call(pro, `/admin/messages/${clientId}?before=${before}`)
  ).json()) as Page;
  expect(older.messages.map((m) => m.body)).toEqual(["Mensaje 1", "Mensaje 2"]);
  expect(older.hasEarlier).toBe(false);
  expect(older.clientName).toBe(profile?.name as string);

  const read = (await (await call(pro, `/admin/messages/${clientId}/read`, "POST")).json()) as Page;
  expect(read.clientName).toBe(profile?.name as string);
  // The client's own view does not carry a name.
  const mine = (await (await call(client, "/me/messages")).json()) as Page;
  expect(mine.clientName).toBeUndefined();
});

test("emails announce new messages without their text and are throttled", async () => {
  await send(client, "/me/messages", "Texto privado del cliente");
  await send(client, "/me/messages", "Otro mensaje");
  const toOwner = await t.db.select().from(accountEmailOutbox);
  expect(toOwner).toHaveLength(1);
  expect(toOwner[0]?.payload).not.toContain("Texto privado");

  await send(pro, `/admin/messages/${client.clientId}`, "Respuesta");
  expect(await t.db.select().from(accountEmailOutbox)).toHaveLength(2);
});

test("clients only see their own thread; staff need client access", async () => {
  await send(client, "/me/messages", "Hola");
  const own = (await (await call(other, "/me/messages")).json()) as { messages: unknown[] };
  expect(own.messages).toEqual([]);
  expect((await call(other, `/admin/messages/${client.clientId}`)).status).toBe(403);
  expect((await send(other, `/admin/messages/${client.clientId}`, "x")).status).toBe(403);
  expect((await call(owner, "/me/messages")).status).toBe(403);
  const empty = await call(client, "/me/messages", "POST", {
    body: "   ",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(empty.status).toBe(400);
});

test("a retried send with the same key stores the message once", async () => {
  const key = crypto.randomUUID();
  await call(client, "/me/messages", "POST", { body: "Una vez", idempotencyKey: key });
  const again = await call(client, "/me/messages", "POST", {
    body: "Una vez",
    idempotencyKey: key,
  });
  expect(((await again.json()) as { messages: unknown[] }).messages).toHaveLength(1);
});
