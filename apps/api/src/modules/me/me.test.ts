import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { errorResponseSchema, meResponseSchema, salonResponseSchema } from "@sob/contracts";
import { clientProfile } from "@sob/db";
import { eq } from "drizzle-orm";
import { type Actor, actor, json, seedFixtures, setupApiTest } from "../../../test/helpers";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let client: Actor;
let owner: Actor;

beforeAll(async () => {
  t = await setupApiTest();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  await seedFixtures(t.db);
  [client, owner] = await Promise.all([
    actor(t, "client", "lucia@example.com"),
    actor(t, "owner", "owner@example.com"),
  ]);
});

describe("GET /salon", () => {
  test("is public and returns the salon name, timezone and booking window", async () => {
    const res = await json(t.app, "/salon", "GET");
    expect(res.status).toBe(200);
    const body = salonResponseSchema.parse(await res.json());
    expect(body).toEqual({
      name: "Test Salon",
      timezone: "America/Argentina/Buenos_Aires",
      slotGranularityMinutes: 30,
      minNoticeMinutes: 60,
      maxDaysAhead: 90,
      onlineBookingEnabled: true,
      onlineApprovalRequired: false,
      clientRescheduleMinHours: null,
    });
  });
});

describe("PATCH /me", () => {
  test("a client updates name and phone, visible on /me and on the booking profile", async () => {
    const res = await json(
      t.app,
      "/me",
      "PATCH",
      { name: "Lucia Perez", phone: "+54 9 11 5555-0000" },
      client.cookie,
    );
    expect(res.status).toBe(200);
    const me = meResponseSchema.parse(await res.json());
    expect(me.user.name).toBe("Lucia Perez");
    expect(me.phone).toBe("+54 9 11 5555-0000");

    const again = meResponseSchema.parse(
      await (await json(t.app, "/me", "GET", undefined, client.cookie)).json(),
    );
    expect(again.user.name).toBe("Lucia Perez");
    expect(again.phone).toBe("+54 9 11 5555-0000");

    const [profile] = await t.db
      .select()
      .from(clientProfile)
      .where(eq(clientProfile.id, client.clientId as string));
    expect(profile?.name).toBe("Lucia Perez");
    expect(profile?.phone).toBe("+54 9 11 5555-0000");
  });

  test("a null phone clears it", async () => {
    await json(t.app, "/me", "PATCH", { phone: "+54 11 5555 0000" }, client.cookie);
    const res = await json(t.app, "/me", "PATCH", { phone: null }, client.cookie);
    expect(meResponseSchema.parse(await res.json()).phone).toBeNull();
  });

  test("anonymous callers get 401 and invalid bodies get 400", async () => {
    expect((await json(t.app, "/me", "PATCH", { name: "X" })).status).toBe(401);
    const bad = await json(t.app, "/me", "PATCH", { name: "" }, client.cookie);
    expect(bad.status).toBe(400);
    expect(errorResponseSchema.parse(await bad.json()).error.code).toBe("validation_error");
  });

  test("an account without a booking profile cannot store a phone", async () => {
    const res = await json(t.app, "/me", "PATCH", { phone: "+54 11 5555 0000" }, owner.cookie);
    expect(res.status).toBe(400);
    const ok = await json(t.app, "/me", "PATCH", { name: "The Owner" }, owner.cookie);
    expect(ok.status).toBe(200);
    expect(meResponseSchema.parse(await ok.json()).user.name).toBe("The Owner");
  });
});

describe("/me/appearance", () => {
  const read = async (cookie?: string) => json(t.app, "/me/appearance", "GET", undefined, cookie);

  test("starts on the default theme and remembers each person's choice", async () => {
    expect(await (await read(client.cookie)).json()).toEqual({ themeId: "citame" });

    const saved = await json(
      t.app,
      "/me/appearance",
      "PUT",
      { themeId: "medianoche" },
      client.cookie,
    );
    expect(saved.status).toBe(200);
    expect(await (await read(client.cookie)).json()).toEqual({ themeId: "medianoche" });
    expect(await (await read(owner.cookie)).json()).toEqual({ themeId: "citame" });

    await json(t.app, "/me/appearance", "PUT", { themeId: "salvia" }, client.cookie);
    expect(await (await read(client.cookie)).json()).toEqual({ themeId: "salvia" });
  });

  test("refuses unknown themes and visitors", async () => {
    const unknown = await json(t.app, "/me/appearance", "PUT", { themeId: "x" }, client.cookie);
    expect(unknown.status).toBe(400);
    expect((await read()).status).toBe(401);
  });
});

describe("/me/calendar-preferences", () => {
  const read = async (cookie?: string) =>
    json(t.app, "/me/calendar-preferences", "GET", undefined, cookie);

  test("calendar filters survive a reload and stay private to the account", async () => {
    const filters = {
      statuses: ["booked"],
      showCancelled: false,
      payment: "paid",
      staffChoice: "requested",
      working: true,
    };
    const saved = await json(
      t.app,
      "/me/calendar-preferences",
      "PUT",
      { defaultView: "week", density: "normal", filters },
      owner.cookie,
    );
    expect(saved.status).toBe(200);
    expect((await (await read(owner.cookie)).json()).filters).toEqual(filters);
    expect((await (await read(client.cookie)).json()).filters).toBeUndefined();
  });

  test("starts on the day view at compact density and remembers each person's choice", async () => {
    expect(await (await read(owner.cookie)).json()).toEqual({
      defaultView: "day",
      density: "compact",
    });
    const saved = await json(
      t.app,
      "/me/calendar-preferences",
      "PUT",
      { defaultView: "week", density: "compact" },
      owner.cookie,
    );
    expect(saved.status).toBe(200);
    expect(await (await read(owner.cookie)).json()).toEqual({
      defaultView: "week",
      density: "compact",
    });
    expect(await (await read(client.cookie)).json()).toEqual({
      defaultView: "day",
      density: "compact",
    });
  });

  test("refuses unknown values and visitors", async () => {
    const bad = await json(
      t.app,
      "/me/calendar-preferences",
      "PUT",
      { defaultView: "year", density: "compact" },
      owner.cookie,
    );
    expect(bad.status).toBe(400);
    expect((await read()).status).toBe(401);
  });
});
