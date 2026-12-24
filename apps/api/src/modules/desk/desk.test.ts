import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  DESK_OPERATOR_HEADER,
  DESKTOP_CLIENT_ID,
  DESKTOP_SIGN_IN_SCOPE,
  deskOperatorsSchema,
  deskPinRevealSchema,
  deskTeamSchema,
  syncPushResponseSchema,
} from "@sob/contracts";
import { auditLog, deskPin, staffProfile } from "@sob/db";
import { eq } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  MONDAY_0900,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { ORIGIN, obtainTokens } from "../../../test/oauth";
import { mutation, uuid } from "../../../test/sync";
import { desktopResource } from "../../oauth/desktop";
import { pinVerifier } from "./service";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let ana: Actor;
const call = (who: Actor, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who.cookie);

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "desk_mode" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  [owner, ana] = await Promise.all([
    actor(t, "owner", "desk-owner@example.com"),
    actor(t, "staff", "desk-ana@example.com", { staffProfileId: f.anaId }),
  ]);
});

const tokenFor = async (who: Actor) =>
  (
    await obtainTokens(t.app, {
      clientId: DESKTOP_CLIENT_ID,
      cookie: who.cookie,
      scope: `${DESKTOP_SIGN_IN_SCOPE} offline_access`,
      redirectUri: "http://127.0.0.1:63282/callback",
      resource: desktopResource(ORIGIN),
    })
  ).tokens.access_token;
const desktop = (token: string, path: string, operator?: string, method = "GET", body?: unknown) =>
  t.app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(operator ? { [DESK_OPERATOR_HEADER]: operator } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

async function enable() {
  const team = await call(owner, "/admin/desk", "PUT", { enabled: true, idleMinutes: 3 });
  expect(team.status, await team.clone().text()).toBe(200);
  const pin = await call(owner, `/admin/desk/pins/${f.anaId}`, "PUT", { pin: "4821" });
  expect(pin.status, await pin.clone().text()).toBe(200);
  return deskTeamSchema.parse(await pin.json());
}
const reveal = async (staffId: string, who = owner) => {
  const response = await call(who, `/admin/desk/pins/${staffId}/reveal`, "POST");
  return response.status === 200
    ? deskPinRevealSchema.parse(await response.json()).pin
    : response.status;
};

test("everyone gets a unique PIN that managers can read out and change", async () => {
  const initial = deskTeamSchema.parse(await (await call(owner, "/admin/desk")).json());
  expect(initial).toMatchObject({ enabled: false, idleMinutes: 2 });
  expect(initial.members.every((m) => m.hasPin)).toBe(true);
  expect(initial.members.find((m) => m.staffId === f.beaId)?.hasAccount).toBe(false);
  expect((await call(ana, "/admin/desk", "PUT", { enabled: true, idleMinutes: 2 })).status).toBe(
    403,
  );
  expect(await reveal(f.anaId, ana)).toBe(403);
  const bea = await reveal(f.beaId);
  expect(bea).toMatch(/^\d{4}$/);
  // No two people share a PIN: typing it is enough to know who it is.
  const taken = await call(owner, `/admin/desk/pins/${f.anaId}`, "PUT", { pin: bea });
  expect(taken.status).toBe(400);
  expect((await call(owner, `/admin/desk/pins/${f.anaId}`, "PUT", { pin: "12345" })).status).toBe(
    400,
  );

  const team = await enable();
  expect(team).toMatchObject({ enabled: true, idleMinutes: 3 });
  expect(await reveal(f.anaId)).toBe("4821");
  const [stored] = await t.db.select().from(deskPin).where(eq(deskPin.staffId, f.anaId));
  expect(stored?.sealed).not.toContain("4821");
  expect(stored && pinVerifier("4821", stored.salt, stored.iterations)).toBe(stored?.hash);
  // Without a PIN a new random one is chosen.
  await call(owner, `/admin/desk/pins/${f.anaId}`, "PUT", {});
  expect(await reveal(f.anaId)).not.toBe("4821");
});

test("a web page unlocked with a PIN acts as its owner", async () => {
  await enable();
  const settings = await call(ana, "/admin/desk/settings");
  expect(await settings.json()).toEqual({ enabled: true, idleMinutes: 3 });
  expect((await call(owner, "/admin/desk/unlock", "POST", { pin: "0001" })).status).toBe(400);
  const unlocked = await call(owner, "/admin/desk/unlock", "POST", { pin: "4821" });
  expect(await unlocked.json()).toEqual({ staffId: f.anaId, displayName: expect.any(String) });
  const asAna = await t.app.request("/admin/peak-prices", {
    headers: { cookie: owner.cookie, [DESK_OPERATOR_HEADER]: f.anaId },
  });
  expect(asAna.status).toBe(403);
  expect((await call(owner, "/admin/peak-prices")).status).toBe(200);
});

test("a front-desk device acts as the professional who unlocked it", async () => {
  // Tokens first: the signing keys do not survive the reset between tests.
  const [ownerToken, anaToken] = await Promise.all([tokenFor(owner), tokenFor(ana)]);
  expect(
    deskOperatorsSchema.parse(await (await desktop(ownerToken, "/admin/desk/operators")).json())
      .operators,
  ).toEqual([]);
  await enable();
  const operators = deskOperatorsSchema.parse(
    await (await desktop(ownerToken, "/admin/desk/operators")).json(),
  );
  expect(operators).toMatchObject({ enabled: true, idleMinutes: 3 });
  expect(operators.operators.map((o) => o.staffId)).toEqual([f.anaId]);

  // Ana's own permissions apply: a professional does not manage prices.
  const reports = "/admin/peak-prices";
  expect((await desktop(ownerToken, reports)).status).toBe(200);
  expect((await desktop(ownerToken, reports, f.anaId)).status).toBe(403);
  // Nobody without a PIN, and nothing that is not an id.
  expect((await desktop(ownerToken, reports, f.beaId)).status).toBe(403);
  expect((await desktop(ownerToken, reports, "ana")).status).toBe(403);

  // A change queued offline is recorded under Ana, the replica stays the owner's.
  const id = uuid();
  const pushed = await desktop(ownerToken, "/sync/push", f.anaId, "POST", {
    deviceId: "desk",
    mutations: [
      {
        ...mutation("appointment.create", {
          id,
          staffId: f.anaId,
          serviceIds: [f.haircutId],
          startsAt: MONDAY_0900,
          clientId: f.clientId,
        }),
        operatorStaffId: f.anaId,
      },
    ],
  });
  expect(pushed.status, await pushed.clone().text()).toBe(200);
  expect(syncPushResponseSchema.parse(await pushed.json()).results[0]?.status).toBe("applied");
  const [entry] = await t.db.select().from(auditLog).where(eq(auditLog.entityId, id));
  expect(entry).toMatchObject({ action: "appointment.create", actorUserId: ana.userId });

  // A device cannot act as someone who may do more than its own account.
  const [profile] = await t.db
    .insert(staffProfile)
    .values({ displayName: "Owner", userId: owner.userId })
    .returning();
  const ownerStaff = profile?.id ?? "";
  // Owner PINs stay with the owner.
  // Ana's own login cannot set the owner's PIN.
  expect((await call(ana, `/admin/desk/pins/${ownerStaff}`, "PUT", { pin: "0000" })).status).toBe(
    403,
  );
  const listed = await desktop(anaToken, "/admin/desk/operators");
  expect(listed.status, await listed.clone().text()).toBe(200);
  expect(deskOperatorsSchema.parse(await listed.json()).operators.map((o) => o.staffId)).toEqual([
    f.anaId,
  ]);
  expect((await desktop(anaToken, "/admin/desk/operators", ownerStaff)).status).toBe(200);
  expect((await desktop(anaToken, "/admin/peak-prices", ownerStaff)).status).toBe(403);
  // The owner's device may act as Ana.
  expect(
    deskOperatorsSchema
      .parse(await (await desktop(ownerToken, "/admin/desk/operators")).json())
      .operators.map((o) => o.staffId)
      .sort(),
  ).toEqual([f.anaId, ownerStaff].sort());
  // Turning the mode off stops acting as anyone.
  await call(owner, "/admin/desk", "PUT", { enabled: false, idleMinutes: 3 });
  expect((await desktop(ownerToken, reports, f.anaId)).status).toBe(403);
});
