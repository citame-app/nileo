import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  type ChainCentre,
  type ChainClientSearch,
  type ChainOverview,
  chainCentreSummarySchema,
  DESKTOP_CLIENT_ID,
  DESKTOP_SIGN_IN_SCOPE,
} from "@sob/contracts";
import { auditLog, chainCentre, clientProfile, timeOff } from "@sob/db";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import {
  type ApiTest,
  actor,
  type Fixtures,
  json,
  MONDAY_0900,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { ORIGIN, obtainTokens } from "../../../test/oauth";
import { desktopResource } from "../../oauth/desktop";

let t: ApiTest;
let owner: string;
let fx: Fixtures;
let fetched: string[];
let hosts: Record<string, string[]>;

/**
 * The "other centre" is this same app: a read of https://centro2.example/api/... is served by its
 * integration routes, so the test covers both ends of the link.
 */
beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "chain",
    deps: {
      now: () => new Date("2026-03-02T12:00:00Z"),
      chainLookup: async (host) => {
        const found = hosts[host];
        if (!found) throw new Error("ENOTFOUND");
        return found;
      },
      chainFetch: async (url, init) => {
        fetched.push(url);
        const { pathname, search } = new URL(url);
        return (t.app as Hono).request(`${pathname.replace(/^\/api/, "")}${search}`, init);
      },
    },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  fx = await seedFixtures(t.db);
  owner = (await actor(t, "owner", "owner@example.com")).cookie;
  fetched = [];
  hosts = {
    "centro2.example": ["93.184.216.34"],
    "intranet.example": ["10.0.0.4"],
  };
});

async function key(scopes: string[]) {
  const res = await json(t.app, "/admin/api-keys", "POST", { name: "Cadena", scopes }, owner);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; secret: string };
}

const add = (url: string, apiKey: string, cookie = owner) =>
  json(t.app, "/admin/chain/centres", "POST", { name: "Centro 2", url, apiKey }, cookie);

test("an owner links another centre and sees both side by side", async () => {
  const { secret } = await key(["chain:read"]);
  const created = await add("centro2.example/", secret);
  expect(created.status).toBe(201);
  const centre = (await created.json()) as ChainCentre;
  expect(centre).toMatchObject({
    url: "https://centro2.example",
    lastError: null,
  });
  expect(centre.keyPrefix).toBe(secret.slice(0, 12));
  expect(fetched[0]).toBe("https://centro2.example/api/integrations/v1/chain/hello");

  const [stored] = await t.db.select().from(chainCentre);
  expect(stored?.sealedKey).not.toContain(secret);

  const res = await json(
    t.app,
    "/admin/chain/overview?from=2026-03-01&to=2026-03-31",
    "GET",
    undefined,
    owner,
  );
  expect(res.status).toBe(200);
  const overview = (await res.json()) as ChainOverview;
  expect(overview.centres.map((row) => row.centreId)).toEqual([null, centre.id]);
  const [own, other] = overview.centres;
  expect(other?.error).toBeNull();
  expect(other?.summary).toEqual(own?.summary ?? null);
  expect(overview.totals.centres).toBe(2);
  expect(overview.totals.appointments).toBe(2 * (own?.summary?.appointments ?? 0));
  expect(overview.totals.revenueCents).toBe(2 * (own?.summary?.revenueCents ?? 0));

  const actions = (await t.db.select().from(auditLog)).map((row) => row.action);
  expect(actions).toContain("chain.centre_added");
});

test("a key without the chain permission is refused, and a revoked one shows as refused", async () => {
  const catalogOnly = await key(["catalog:read"]);
  expect((await add("https://centro2.example", catalogOnly.secret)).status).toBe(400);
  const res = await t.app.request("/integrations/v1/chain/summary?from=2026-03-01&to=2026-03-02", {
    headers: { authorization: `Bearer ${catalogOnly.secret}` },
  });
  expect(res.status).toBe(403);

  const chain = await key(["chain:read"]);
  expect((await add("https://centro2.example", chain.secret)).status).toBe(201);
  expect(
    (await json(t.app, `/admin/api-keys/${chain.id}`, "DELETE", undefined, owner)).status,
  ).toBe(204);
  const overview = (await (
    await json(
      t.app,
      "/admin/chain/overview?from=2026-03-01&to=2026-03-02",
      "GET",
      undefined,
      owner,
    )
  ).json()) as ChainOverview;
  expect(overview.centres[1]).toMatchObject({
    error: "rejected",
    summary: null,
  });
  expect(overview.totals.centres).toBe(1);
  const [stored] = await t.db.select().from(chainCentre);
  expect(stored?.lastError).toBe("rejected");
});

test("private, plain http and own addresses are never read; staff cannot manage the chain", async () => {
  const { secret } = await key(["chain:read"]);
  expect((await add("https://intranet.example", secret)).status).toBe(400);
  expect((await add("http://centro2.example", secret)).status).toBe(400);
  expect((await add("https://localhost:3000", secret)).status).toBe(400);
  expect(fetched).toEqual([]);
  const staff = (await actor(t, "staff", "staff@example.com")).cookie;
  expect((await add("https://centro2.example", secret, staff)).status).toBe(403);
  expect((await json(t.app, "/admin/chain/centres", "GET", undefined, staff)).status).toBe(403);
});

test("what a centre shares holds totals only", async () => {
  const { secret } = await key(["chain:read"]);
  const res = await t.app.request("/integrations/v1/chain/summary?from=2026-03-01&to=2026-03-31", {
    headers: { authorization: `Bearer ${secret}` },
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(chainCentreSummarySchema.strict().safeParse(body).success).toBe(true);
});

test("the booking page offers the linked centres the owner chooses", async () => {
  const { secret } = await key(["chain:read"]);
  const centre = (await (await add("https://centro2.example", secret)).json()) as ChainCentre;
  expect(centre.scopes).toEqual(["chain:read"]);
  expect(centre.showInBooking).toBe(true);

  const listed = await (await t.app.request("/salon/chain")).json();
  expect(listed).toEqual({
    centres: [
      {
        name: "Centro 2",
        address: null,
        bookingUrl: "https://centro2.example/book",
      },
    ],
  });

  const hidden = await json(
    t.app,
    `/admin/chain/centres/${centre.id}`,
    "PATCH",
    { showInBooking: false },
    owner,
  );
  expect(((await hidden.json()) as ChainCentre).showInBooking).toBe(false);
  expect(await (await t.app.request("/salon/chain")).json()).toEqual({
    centres: [],
  });

  const refreshed = await json(t.app, "/admin/chain/centres/refresh", "POST", undefined, owner);
  expect(refreshed.status).toBe(200);
  expect(fetched.at(-1)).toBe("https://centro2.example/api/integrations/v1/chain/hello");
});

test("an owner opens another centre without signing in again, once per pass", async () => {
  const readOnly = await key(["chain:read"]);
  const first = (await (
    await add("https://centro2.example", readOnly.secret)
  ).json()) as ChainCentre;
  const refused = await json(t.app, `/admin/chain/centres/${first.id}/sign-in`, "POST", {}, owner);
  expect(refused.status).toBe(403);
  await json(t.app, `/admin/chain/centres/${first.id}`, "DELETE", undefined, owner);

  const { secret } = await key(["chain:read", "chain:sign-in"]);
  const centre = (await (await add("https://centro2.example", secret)).json()) as ChainCentre;
  expect(centre.scopes).toEqual(["chain:read", "chain:sign-in"]);
  const res = await json(t.app, `/admin/chain/centres/${centre.id}/sign-in`, "POST", {}, owner);
  expect(res.status).toBe(200);
  const pass = (await res.json()) as { ticket: string; enterUrl: string };
  expect(pass.enterUrl).toBe("https://centro2.example/api/chain/enter");

  const enter = () =>
    t.app.request("/chain/enter", {
      method: "POST",
      headers: {
        origin: "https://centro1.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ ticket: pass.ticket }).toString(),
    });
  const entered = await enter();
  expect(entered.status).toBe(303);
  expect(entered.headers.get("location")).toBe("/admin");
  expect(entered.headers.getSetCookie().join(";")).toContain("session_token");
  const again = await enter();
  expect(again.headers.get("location")).toBe("/sign-in");
  expect(again.headers.getSetCookie()).toEqual([]);
});

test("a professional who also works in another centre is busy here when booked there", async () => {
  await actor(t, "staff", "ana@example.com", { staffProfileId: fx.anaId });
  const booker = await key(["bookings:write"]);
  const booked = await t.app.request("/integrations/v1/appointments", {
    method: "POST",
    headers: {
      authorization: `Bearer ${booker.secret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "Marta",
      phone: "+34600112233",
      serviceIds: [fx.haircutId],
      staffId: fx.anaId,
      startsAt: MONDAY_0900,
      requestId: crypto.randomUUID(),
    }),
  });
  expect(booked.status).toBe(201);

  const readOnly = await key(["chain:read"]);
  const centre = (await (
    await add("https://centro2.example", readOnly.secret)
  ).json()) as ChainCentre;
  const link = (email: string) =>
    json(
      t.app,
      `/admin/staff-calendars/${fx.beaId}/chain`,
      "POST",
      { centreId: centre.id, email },
      owner,
    );
  expect((await link("ana@example.com")).status).toBe(400);
  await json(t.app, `/admin/chain/centres/${centre.id}`, "DELETE", undefined, owner);

  const { secret } = await key(["chain:staff"]);
  const staffCentre = (await (await add("https://centro2.example", secret)).json()) as ChainCentre;
  const linkStaff = (email: string) =>
    json(
      t.app,
      `/admin/staff-calendars/${fx.beaId}/chain`,
      "POST",
      { centreId: staffCentre.id, email },
      owner,
    );
  expect((await linkStaff("nadie@example.com")).status).toBe(400);
  const linked = await linkStaff("ana@example.com");
  expect(linked.status).toBe(201);
  const body = (await linked.json()) as {
    calendars: { chainCentreId: string | null; busyCount: number }[];
  };
  expect(body.calendars).toMatchObject([{ chainCentreId: staffCentre.id, busyCount: 1 }]);
  const copies = await t.db.select().from(timeOff).where(eq(timeOff.staffId, fx.beaId));
  expect(copies.map((row) => row.startsAt.toISOString())).toEqual([MONDAY_0900]);
  expect(copies[0]?.externalCalendarId).not.toBeNull();

  // Leaving the chain removes the upcoming copies.
  await json(t.app, `/admin/chain/centres/${staffCentre.id}`, "DELETE", undefined, owner);
  const after = await t.db.select().from(timeOff).where(eq(timeOff.staffId, fx.beaId));
  expect(after.every((row) => row.deletedAt !== null)).toBe(true);
});

test("a client of another centre is found by phone and copied here with her contact details", async () => {
  const booker = await key(["bookings:write"]);
  const booked = await t.app.request("/integrations/v1/appointments", {
    method: "POST",
    headers: {
      authorization: `Bearer ${booker.secret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "Marta",
      phone: "+34600112233",
      serviceIds: [fx.haircutId],
      staffId: fx.anaId,
      startsAt: MONDAY_0900,
      requestId: crypto.randomUUID(),
    }),
  });
  expect(booked.status).toBe(201);

  // A centre shared without the clients permission is not asked.
  const readOnly = await key(["chain:read"]);
  expect((await add("https://centro2.example", readOnly.secret)).status).toBe(201);
  const search = (body: unknown, cookie = owner) =>
    json(t.app, "/admin/chain/clients/search", "POST", body, cookie);
  expect(
    ((await (await search({ phone: "600112233" })).json()) as { centres: [] }).centres,
  ).toEqual([]);
  await t.db.delete(chainCentre);

  const shared = await key(["chain:clients"]);
  const centre = (await (
    await add("https://centro2.example", shared.secret)
  ).json()) as ChainCentre;
  expect(centre.scopes).toEqual(["chain:clients"]);
  const listed = await json(t.app, "/admin/chain/clients/centres", "GET", undefined, owner);
  expect(await listed.json()).toEqual({
    centres: [{ id: centre.id, name: "Centro 2" }],
  });
  expect((await search({})).status).toBe(400);
  const res = await search({ phone: "600 11 22 33" });
  expect(res.status, await res.clone().text()).toBe(200);
  const found = (await res.json()) as ChainClientSearch;
  expect(found.centres).toHaveLength(1);
  const [match] = found.centres[0]?.clients ?? [];
  expect(found.centres[0]?.error).toBeNull();
  expect(match).toMatchObject({
    name: "Marta",
    phone: "+34600112233",
    visits: 0,
    points: 0,
  });
  expect(match?.upcoming).toEqual([{ startsAt: MONDAY_0900, services: ["Haircut"] }]);
  const none = (await (await search({ email: "nadie@example.com" })).json()) as ChainClientSearch;
  expect(none.centres[0]?.clients).toEqual([]);

  const customer = (await actor(t, "client", "cliente@example.com")).cookie;
  expect((await search({ phone: "600112233" }, customer)).status).toBe(403);

  const id = crypto.randomUUID();
  const imported = await json(
    t.app,
    "/admin/chain/clients/import",
    "POST",
    { centreId: centre.id, ref: match?.ref, id },
    owner,
  );
  expect(imported.status, await imported.clone().text()).toBe(201);
  const [copy] = await t.db.select().from(clientProfile).where(eq(clientProfile.id, id));
  expect(copy).toMatchObject({
    name: "Marta",
    phone: "+34600112233",
    notes: null,
  });
  const missing = await json(
    t.app,
    "/admin/chain/clients/import",
    "POST",
    { centreId: centre.id, ref: crypto.randomUUID(), id: crypto.randomUUID() },
    owner,
  );
  expect(missing.status).toBe(404);

  const actions = (await t.db.select().from(auditLog)).map((row) => row.action);
  expect(actions).toEqual(
    expect.arrayContaining(["chain.client_lookup", "chain.client_read", "chain.client_search"]),
  );
});

test("the desktop reads the chain report and the linked centres but never changes the chain", async () => {
  const token = (
    await obtainTokens(t.app, {
      clientId: DESKTOP_CLIENT_ID,
      cookie: owner,
      scope: `${DESKTOP_SIGN_IN_SCOPE} offline_access`,
      redirectUri: "http://127.0.0.1:63282/callback",
      resource: desktopResource(ORIGIN),
    })
  ).tokens.access_token;
  const desktop = (path: string, method = "GET", body?: unknown) =>
    t.app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  for (const path of [
    "/admin/chain/overview?from=2026-03-01&to=2026-03-31",
    "/admin/chain/settlement?from=2026-03-01&to=2026-03-31",
    "/admin/chain/centres",
  ]) {
    expect((await desktop(path)).status).toBe(200);
  }
  const added = await desktop("/admin/chain/centres", "POST", {
    name: "Centro 2",
    url: "https://centro2.example",
    apiKey: "sob_x",
  });
  expect(added.status).toBe(403);
  const signIn = await desktop(
    "/admin/chain/centres/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa/sign-in",
    "POST",
  );
  expect(signIn.status).toBe(403);
  expect((await desktop("/admin/chain/shipments")).status).toBe(403);
});
