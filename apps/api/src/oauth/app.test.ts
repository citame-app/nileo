import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  APP_CLIENT_ID,
  APP_DEVICE_TOKEN_PREFIX,
  APP_SIGN_IN_SCOPE,
  appDeviceLinkResponseSchema,
  DESKTOP_CLIENT_ID,
  DESKTOP_SIGN_IN_SCOPE,
  desktopDevicesSchema,
  deviceAccessTokenResponseSchema,
} from "@sob/contracts";
import { user } from "@sob/db";
import { eq } from "drizzle-orm";
import { type Actor, actor, seedFixtures, setupApiTest } from "../../test/helpers";
import {
  authorizeFlow,
  ORIGIN,
  obtainTokens,
  registerClient,
  tokenFor,
  tokenRequest,
} from "../../test/oauth";
import { appResource } from "./app";
import { desktopResource } from "./desktop";

let t: Awaited<ReturnType<typeof setupApiTest>>;
beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "oauth_app", env: { RATE_LIMIT_OAUTH_MAX: "200" } });
  await t.reset();
  await seedFixtures(t.db);
});
afterAll(async () => t.close());

const resource = appResource(ORIGIN);
const phoneRedirect = "citame://oauth/callback";
const loopbackRedirect = "http://127.0.0.1:51234/callback";
const range = "from=2026-03-01T00:00:00.000Z&to=2026-03-08T00:00:00.000Z";

const bearer = (path: string, token: string, init: RequestInit = {}) =>
  t.app.request(path, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) },
  });
const appEndpoint = (action: string, body: unknown, token?: string) =>
  t.app.request(`/api/auth/app/${action}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });

async function enrollmentToken(who: Pick<Actor, "cookie">, redirectUri = phoneRedirect) {
  const { tokens } = await obtainTokens(t.app, {
    clientId: APP_CLIENT_ID,
    cookie: who.cookie,
    scope: APP_SIGN_IN_SCOPE,
    resource,
    redirectUri,
  });
  return tokens.access_token;
}

function keyPair() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32)
    .toString("base64url");
  return { publicKey, privateKey: pair.privateKey };
}

async function linkApp(who: Pick<Actor, "cookie">, label: string) {
  const access = await enrollmentToken(who);
  const key = keyPair();
  const linked = await appEndpoint("link", { label, publicKey: key.publicKey }, access);
  expect(linked.status).toBe(200);
  const { deviceId } = appDeviceLinkResponseSchema.parse(await linked.json());
  const proof = (
    action: "token" | "revoke",
    issuedAt = Math.floor(Date.now() / 1000),
    context = "citame-app-v1",
    audience = resource,
  ) => {
    const nonce = randomBytes(32).toString("base64url");
    const message = [context, audience, deviceId, action, issuedAt, nonce].join("\n");
    return {
      deviceId,
      issuedAt,
      nonce,
      signature: sign(null, Buffer.from(message), key.privateKey).toString("base64url"),
    };
  };
  const token = async () => {
    const response = await appEndpoint("token", proof("token"));
    expect(response.status).toBe(200);
    return deviceAccessTokenResponseSchema.parse(await response.json());
  };
  return { id: deviceId, proof, token };
}

test("sob-app completes the PKCE code exchange through the custom scheme and loopback redirects", async () => {
  const owner = await actor(t, "owner", "app-pkce@example.com");
  for (const redirectUri of [phoneRedirect, loopbackRedirect]) {
    const flow = await authorizeFlow(t.app, {
      clientId: APP_CLIENT_ID,
      cookie: owner.cookie,
      scope: APP_SIGN_IN_SCOPE,
      resource,
      redirectUri,
    });
    expect(flow.code).toBeString();
    expect(flow.finalUrl?.href.startsWith(`${redirectUri}?`)).toBe(true);
    const issued = await tokenRequest(t.app, {
      grant_type: "authorization_code",
      client_id: APP_CLIENT_ID,
      code: flow.code ?? "",
      code_verifier: flow.verifier,
      redirect_uri: redirectUri,
      resource,
    });
    expect(issued.res.status).toBe(200);
    expect(issued.body.access_token).toBeString();
    expect(issued.body.refresh_token).toBeUndefined();
    // The OAuth access token only enrolls a device; it is never a bearer for the API.
    const access = String(issued.body.access_token);
    expect([401, 403]).toContain((await bearer(`/appointments?${range}`, access)).status);
    expect((await bearer("/me", access)).status).toBe(401);
  }

  // Exact redirect matching: another path, host or scheme is refused.
  for (const redirectUri of [
    "citame://oauth/other",
    "citame://evil/callback",
    "evil://oauth/callback",
    "http://localhost:51234/callback",
  ]) {
    const flow = await authorizeFlow(t.app, {
      clientId: APP_CLIENT_ID,
      cookie: owner.cookie,
      scope: APP_SIGN_IN_SCOPE,
      resource,
      redirectUri,
    });
    expect(flow.code).toBeNull();
  }
  // PKCE S256 is required.
  const plain = await authorizeFlow(t.app, {
    clientId: APP_CLIENT_ID,
    cookie: owner.cookie,
    scope: APP_SIGN_IN_SCOPE,
    resource,
    redirectUri: phoneRedirect,
    challengeMethod: "plain",
  });
  expect(plain.code).toBeNull();
  // The app client holds no other scope.
  const mcp = await authorizeFlow(t.app, {
    clientId: APP_CLIENT_ID,
    cookie: owner.cookie,
    scope: `${APP_SIGN_IN_SCOPE} mcp:read`,
    resource,
    redirectUri: phoneRedirect,
  });
  expect(mcp.code).toBeNull();
});

test("app:sign-in is never grantable to dynamically registered or MCP clients", async () => {
  const owner = await actor(t, "owner", "app-scope@example.com");
  const { res } = await registerClient(t.app, { scope: `mcp:read ${APP_SIGN_IN_SCOPE}` });
  expect(res.status).toBeGreaterThanOrEqual(400);
  const { client } = await registerClient(t.app);
  const flow = await authorizeFlow(t.app, {
    clientId: client.client_id,
    cookie: owner.cookie,
    scope: `mcp:read ${APP_SIGN_IN_SCOPE}`,
  });
  expect(flow.code).toBeNull();
  // Nor can the desktop client ask for it, or the app client for the desktop audience.
  const desktop = await authorizeFlow(t.app, {
    clientId: DESKTOP_CLIENT_ID,
    cookie: owner.cookie,
    scope: APP_SIGN_IN_SCOPE,
    resource,
    redirectUri: loopbackRedirect,
  });
  expect(desktop.code).toBeNull();
  const crossed = await authorizeFlow(t.app, {
    clientId: APP_CLIENT_ID,
    cookie: owner.cookie,
    scope: APP_SIGN_IN_SCOPE,
    resource: desktopResource(ORIGIN),
    redirectUri: phoneRedirect,
  });
  if (crossed.code) {
    const issued = await tokenRequest(t.app, {
      grant_type: "authorization_code",
      client_id: APP_CLIENT_ID,
      code: crossed.code,
      code_verifier: crossed.verifier,
      redirect_uri: phoneRedirect,
      resource: desktopResource(ORIGIN),
    });
    expect(issued.res.status).not.toBe(200);
  }
});

test("a linked app device gets short-lived tokens accepted on every staff route except sync", async () => {
  const owner = await actor(t, "owner", "app-owner@example.com");
  const staff = await actor(t, "staff", "app-staff@example.com");
  const ownerDevice = await linkApp(owner, "Owner phone · Android");
  const staffDevice = await linkApp(staff, "Reception tablet");

  const issued = await ownerDevice.token();
  expect(issued.access_token.startsWith(APP_DEVICE_TOKEN_PREFIX)).toBe(true);
  expect(issued.token_type).toBe("Bearer");
  expect(issued.expires_in).toBeLessThanOrEqual(900);
  const ownerToken = issued.access_token;
  const staffToken = (await staffDevice.token()).access_token;

  const me = await bearer("/me", ownerToken);
  expect(me.status).toBe(200);
  expect(await me.json()).toMatchObject({ user: { id: owner.userId, role: "owner" } });
  expect((await bearer(`/appointments?${range}`, staffToken)).status).toBe(200);
  expect((await bearer(`/appointments?${range}`, ownerToken)).status).toBe(200);
  // Outside the desktop proxy allowlist, and the route's own role policy decides.
  expect((await bearer("/admin/staff", ownerToken)).status).toBe(200);
  expect((await bearer("/admin/staff", staffToken)).status).toBe(200);
  const provision = (token: string) =>
    bearer("/admin/staff-accounts", token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
  expect((await provision(staffToken)).status).toBe(403);
  // A write without Origin is not blocked by the cross-origin check: validation answers.
  expect((await provision(ownerToken)).status).toBe(400);
  // The app works online: no sync, and the token is no MCP or desktop credential.
  for (const path of ["/sync/pull", "/sync/stream"]) {
    const refused = await bearer(path, ownerToken);
    expect(refused.status).toBe(403);
  }
  expect((await bearer("/mcp", ownerToken)).status).toBe(401);
  // Proofs are bound to their client: an app device cannot mint a desktop token.
  expect(
    (
      await t.app.request("/api/auth/desktop/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          ownerDevice.proof("token", undefined, "citame-desktop-v1", desktopResource(ORIGIN)),
        ),
      })
    ).status,
  ).toBe(404);
  // Proofs are single use, timed and signed over the app context.
  const once = ownerDevice.proof("token");
  expect((await appEndpoint("token", once)).status).toBe(200);
  expect((await appEndpoint("token", once)).status).toBe(401);
  expect(
    (await appEndpoint("token", ownerDevice.proof("token", Math.floor(Date.now() / 1000) - 600)))
      .status,
  ).toBe(401);
  expect(
    (await appEndpoint("token", ownerDevice.proof("token", undefined, "citame-desktop-v1"))).status,
  ).toBe(401);
  // A tampered token is refused.
  expect((await bearer("/me", `${ownerToken.slice(0, -2)}xx`)).status).toBe(401);

  const list = await t.app.request("/me/desktop-devices", {
    headers: { cookie: owner.cookie, origin: ORIGIN },
  });
  expect(desktopDevicesSchema.parse(await list.json()).devices).toEqual([
    {
      id: ownerDevice.id,
      kind: "app",
      label: "Owner phone · Android",
      linkedAt: expect.any(String),
      lastSeenAt: expect.any(String),
    },
  ]);
  // The app may also manage the account's devices, like a signed-in browser.
  expect((await bearer("/me/desktop-devices", ownerToken)).status).toBe(200);
});

test("enrollment needs an app authorization and a centre account", async () => {
  const client = await actor(t, "client", "app-customer@example.com");
  const access = await enrollmentToken(client);
  const { publicKey } = keyPair();
  const refused = await appEndpoint("link", { label: "Customer phone", publicKey }, access);
  expect(refused.status).toBe(403);
  expect((await appEndpoint("link", { label: "No token", publicKey })).status).toBe(401);

  const owner = await actor(t, "owner", "app-cross@example.com");
  const { tokens: desktop } = await obtainTokens(t.app, {
    clientId: DESKTOP_CLIENT_ID,
    cookie: owner.cookie,
    scope: DESKTOP_SIGN_IN_SCOPE,
    resource: desktopResource(ORIGIN),
    redirectUri: loopbackRedirect,
  });
  expect(
    (await appEndpoint("link", { label: "Desktop token", publicKey }, desktop.access_token)).status,
  ).toBe(401);
  const mcp = await tokenFor(t, owner, "mcp:read");
  expect(
    (await appEndpoint("link", { label: "MCP token", publicKey }, mcp.tokens.access_token)).status,
  ).toBe(401);
  // The app enrollment token cannot link a desktop device either.
  const appAccess = await enrollmentToken(owner);
  expect(
    (
      await t.app.request("/api/auth/desktop/link", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${appAccess}` },
        body: JSON.stringify({ label: "App token", publicKey }),
      })
    ).status,
  ).toBe(401);
});

test("client accounts are refused with a centre-account error", async () => {
  const demoted = await actor(t, "staff", "app-demoted@example.com");
  const device = await linkApp(demoted, "Former staff phone");
  const { access_token } = await device.token();
  expect((await bearer(`/appointments?${range}`, access_token)).status).toBe(200);
  await t.db.update(user).set({ role: "client" }).where(eq(user.id, demoted.userId));
  const refused = await bearer(`/appointments?${range}`, access_token);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({
    error: { code: "forbidden", message: "A centre account is required" },
  });
  expect((await appEndpoint("token", device.proof("token"))).status).toBe(403);
});

test("revoked devices and connections stop the app tokens at once", async () => {
  const owner = await actor(t, "owner", "app-revoke@example.com");
  const phone = await linkApp(owner, "Phone");
  const laptop = await linkApp(owner, "Laptop");
  const tablet = await linkApp(owner, "Tablet");
  const phoneToken = (await phone.token()).access_token;
  const laptopToken = (await laptop.token()).access_token;
  const tabletToken = (await tablet.token()).access_token;

  const web = { cookie: owner.cookie, origin: ORIGIN };
  const removed = await t.app.request(`/me/desktop-devices/${phone.id}`, {
    method: "DELETE",
    headers: web,
  });
  expect(removed.status).toBe(204);
  expect((await bearer(`/appointments?${range}`, phoneToken)).status).toBe(401);
  expect((await appEndpoint("token", phone.proof("token"))).status).toBe(404);
  expect((await bearer(`/appointments?${range}`, laptopToken)).status).toBe(200);

  // The device can also disconnect itself.
  expect((await appEndpoint("revoke", laptop.proof("revoke"))).status).toBe(204);
  expect((await appEndpoint("revoke", laptop.proof("revoke"))).status).toBe(404);
  expect((await bearer("/me", laptopToken)).status).toBe(401);

  // Removing the app connection disconnects every app device but no desktop device.
  const { tokens: desktop } = await obtainTokens(t.app, {
    clientId: DESKTOP_CLIENT_ID,
    cookie: owner.cookie,
    scope: DESKTOP_SIGN_IN_SCOPE,
    resource: desktopResource(ORIGIN),
    redirectUri: loopbackRedirect,
  });
  const desktopKey = keyPair();
  const desktopLink = await t.app.request("/api/auth/desktop/link", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${desktop.access_token}`,
    },
    body: JSON.stringify({ label: "Front desk PC", publicKey: desktopKey.publicKey }),
  });
  expect(desktopLink.status).toBe(200);
  const disconnect = await t.app.request(`/me/connections/${APP_CLIENT_ID}`, {
    method: "DELETE",
    headers: web,
  });
  expect(disconnect.status).toBe(204);
  expect((await bearer("/me", tabletToken)).status).toBe(401);
  const list = await t.app.request("/me/desktop-devices", { headers: web });
  expect(desktopDevicesSchema.parse(await list.json()).devices).toEqual([
    expect.objectContaining({ kind: "desktop", label: "Front desk PC" }),
  ]);
});
