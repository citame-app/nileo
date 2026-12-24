import { expect, test } from "@playwright/test";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  appDeviceLinkResponseSchema,
  deviceAccessTokenResponseSchema,
  oauthAccessTokenResponseSchema,
} from "@sob/contracts";
import { createPkce, randomToken } from "../../app/src/auth/pkce";
import {
  authorizeUrl,
  codeExchangeBody,
  proofMessage,
  readCallback,
  type ProofAction,
} from "../../app/src/auth/protocol";
import { asOwner, BASE_URL } from "./admin-helpers";
import { PASSWORD, uniqueEmail } from "./helpers";

test("the native app links a professional, uses the online API and disconnects", async ({
  page,
  request,
  isMobile,
}) => {
  const server = new URL(BASE_URL).origin;
  const email = uniqueEmail("app");
  const owner = await asOwner();
  try {
    const created = await owner.post("/api/admin/staff-accounts", {
      data: { name: "App sign in", email, password: PASSWORD },
    });
    expect(created.status()).toBe(201);
  } finally {
    await owner.dispose();
  }

  const state = randomToken(32);
  const { challenge, verifier } = await createPkce();
  const redirectUri = isMobile ? undefined : "http://127.0.0.1:53215/callback";
  await page.goto(authorizeUrl({ server, state, challenge, redirectUri }));
  await expect(page).toHaveURL(/\/sign-in\?.*sig=/);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/consent\?/);
  await expect(page.getByRole("button", { name: "Allow access" })).toBeVisible();
  // Read the callback here so the browser never launches an installed app.
  const consent = await page.request.post("/api/auth/oauth2/consent", {
    headers: { origin: server },
    data: { accept: true, oauth_query: new URL(page.url()).search.slice(1) },
  });
  expect(consent.ok()).toBe(true);
  const callback = readCallback((await consent.json()).url, state, redirectUri);
  if (callback.kind !== "code") throw new Error("Missing app callback code");
  const exchange = await request.post("/api/auth/oauth2/token", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    data: codeExchangeBody({ server, code: callback.code, verifier, redirectUri }),
  });
  const enrollment = oauthAccessTokenResponseSchema.parse(await exchange.json());
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const link = await request.post("/api/auth/app/link", {
    headers: { authorization: "Bearer " + enrollment.access_token },
    data: {
      label: "Nileo app",
      publicKey: publicKey
        .export({ type: "spki", format: "der" })
        .subarray(-32)
        .toString("base64url"),
    },
  });
  const { deviceId } = appDeviceLinkResponseSchema.parse(await link.json());
  const device = (action: ProofAction) => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const nonce = randomToken(32);
    const input = proofMessage({ server, deviceId, action, issuedAt, nonce });
    const signature = sign(null, Buffer.from(input), privateKey).toString("base64url");
    return request.post("/api/auth/app/" + action, {
      data: { deviceId, issuedAt, nonce, signature },
    });
  };
  const access = deviceAccessTokenResponseSchema.parse(await (await device("token")).json());
  const get = (path: string) =>
    request.get(path, { headers: { authorization: "Bearer " + access.access_token } });
  expect((await (await get("/api/me")).json()).user).toMatchObject({ email, role: "staff" });
  expect((await get("/api/admin/staff")).status()).toBe(200);
  expect((await get("/api/sync/pull?since=0")).status()).toBe(403);
  expect((await device("revoke")).status()).toBe(204);
  expect((await get("/api/me")).status()).toBe(401);
  expect((await device("token")).status()).toBe(404);
});
