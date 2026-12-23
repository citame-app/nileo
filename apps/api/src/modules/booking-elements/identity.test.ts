import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { clientProfile, session, user } from "@sob/db";
import { eq } from "drizzle-orm";
import { type ApiTest, setupApiTest, PASSWORD } from "../../../test/helpers";
import type { AppDeps } from "../../app";
import { createAccount } from "../../auth/accounts";
import { createAuth, type Auth } from "../../auth/auth";
import { updateEmailDelivery } from "../../notifications/email-delivery";
import type { EmailMessage } from "../../notifications/providers/types";
import { clientForToken, requestCode, verifyCode } from "./identity";

const origin = "https://booking.example.org";
const other = "https://other.example.org";
const input = { name: "New client", email: "Client@example.org", locale: "es" } as const;
let t: ApiTest;
let deps: AppDeps;
let auth: Auth;
const messages: EmailMessage[] = [];
beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "booking_identity" });
}, 30000);
beforeEach(async () => {
  await t.reset();
  messages.length = 0;
  deps = {
    db: t.db,
    config: t.config,
    valkey: t.valkey.client,
    emailProvider: {
      async send(message) {
        messages.push(message);
        return { messageId: "test" };
      },
    },
  };
  auth = createAuth(deps);
}, 30000);
afterAll(async () => {
  await t.close();
});
async function challenge() {
  const response = await requestCode(deps, origin, input);
  const message = messages.at(-1);
  const code = message?.text.match(/\b\d{6}\b/)?.[0];
  if (!code) throw new Error("Missing code");
  expect(Object.keys(response)).toEqual(["challengeId"]);
  expect(message?.to).toBe("client@example.org");
  return { challengeId: response.challengeId, code };
}

test("a single-use code grants a scoped client identity only on the requesting site", async () => {
  const proof = await challenge();
  expect(await t.db.select().from(user)).toHaveLength(0);
  await expect(verifyCode(deps, auth, other, proof)).rejects.toMatchObject({
    code: "unauthorized",
  });
  const results = await Promise.allSettled([
    verifyCode(deps, auth, origin, proof),
    verifyCode(deps, auth, origin, proof),
  ]);
  const successes = results.filter((item) => item.status === "fulfilled");
  expect(successes).toHaveLength(1);
  const token = successes[0]!.value.token;
  await expect(clientForToken(deps, other, token)).rejects.toMatchObject({ code: "unauthorized" });
  const client = await clientForToken(deps, origin, token);
  expect(client).toMatchObject({
    name: input.name,
    role: "client",
    email: "client@example.org",
    staffId: null,
  });
  expect(client.clientId).toBeTruthy();
  expect(await t.db.select().from(session)).toHaveLength(0);
  const me = await t.app.request("/me", { headers: { authorization: "Bearer " + token } });
  expect(me.status).toBe(401);
  expect(await t.db.select().from(clientProfile)).toHaveLength(1);
  await t.db.update(user).set({ role: "staff" }).where(eq(user.id, client.userId));
  await expect(clientForToken(deps, origin, token)).rejects.toMatchObject({ code: "unauthorized" });
  await t.db.update(user).set({ role: "client" }).where(eq(user.id, client.userId));
  await expect(clientForToken(deps, origin, token)).rejects.toMatchObject({ code: "unauthorized" });
});

test("challenge attempts and send limits cannot be raced or avoided by changing origin or case", async () => {
  const proof = await challenge();
  await expect(
    requestCode(deps, other, { ...input, email: input.email.toUpperCase() }),
  ).rejects.toMatchObject({ code: "rate_limited" });
  expect(messages).toHaveLength(1);
  const wrong = { ...proof, code: proof.code === "000000" ? "111111" : "000000" };
  await Promise.all(
    Array.from({ length: 5 }, () =>
      expect(verifyCode(deps, auth, origin, wrong)).rejects.toMatchObject({ code: "unauthorized" }),
    ),
  );
  await expect(verifyCode(deps, auth, origin, proof)).rejects.toMatchObject({
    code: "unauthorized",
  });
  expect(await t.db.select().from(user)).toHaveLength(0);
});

test.each(["staff", "owner", "client"] as const)(
  "existing %s or unverified account cannot be claimed",
  async (role) => {
    await createAccount(
      { auth, db: t.db },
      {
        role,
        email: input.email,
        name: "Existing",
        password: PASSWORD,
        emailVerified: role !== "client",
      },
    );
    const proof = await challenge();
    await expect(verifyCode(deps, auth, origin, proof)).rejects.toMatchObject({
      code: "unauthorized",
    });
    expect(await t.db.select().from(user)).toMatchObject([
      { role, name: "Existing", emailVerified: role !== "client" },
    ]);
  },
);

test("disabled public signup still accepts an existing verified client without changing it", async () => {
  const existing = await createAccount(
    { auth, db: t.db },
    { role: "client", email: input.email, name: "Existing", password: PASSWORD },
  );
  deps.config = { ...t.config, auth: { ...t.config.auth, disablePublicSignup: true } };
  const { token } = await verifyCode(deps, auth, origin, await challenge());
  expect(await clientForToken(deps, origin, token)).toMatchObject({
    clientId: existing.clientId,
    name: "Existing",
  });
  const { challengeId } = await requestCode(deps, origin, {
    ...input,
    email: "missing@example.org",
  });
  const code = messages.at(-1)!.text.match(/\b\d{6}\b/)![0];
  await expect(verifyCode(deps, auth, origin, { challengeId, code })).rejects.toMatchObject({
    code: "unauthorized",
  });
  expect(await t.db.select().from(user)).toHaveLength(1);
});

test("dashboard email settings override the server transport and disabled delivery fails closed", async () => {
  const owner = await createAccount(
    { auth, db: t.db },
    { role: "owner", email: "owner@example.org", name: "Owner", password: PASSWORD },
  );
  const config = t.config.notifications;
  const { revision } = await updateEmailDelivery(t.db, config, owner.userId, {
    revision: null,
    settings: { provider: "resend", fromEmail: "salon@example.org", fromName: "Salon" },
    secret: "re_testonly",
  });
  const sent: string[] = [];
  deps.emailFetch = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      sent.push(String(init?.body));
      return Response.json({ id: crypto.randomUUID() });
    },
    { preconnect: fetch.preconnect },
  );
  await requestCode(deps, origin, input);
  expect(messages).toHaveLength(0);
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0]!).text).toMatch(/\b\d{6}\b/);
  await updateEmailDelivery(t.db, config, owner.userId, {
    revision,
    settings: { provider: "disabled" },
  });
  await expect(
    requestCode(deps, origin, { ...input, email: "another@example.org" }),
  ).rejects.toMatchObject({ code: "email_unavailable" });
});

test("booking verification never restores an archived client", async () => {
  const account = await createAccount(
    { auth, db: t.db },
    { role: "client", email: input.email, name: "Existing", password: PASSWORD },
  );
  const proof = await challenge();
  await t.db
    .update(clientProfile)
    .set({ deletedAt: new Date() })
    .where(eq(clientProfile.userId, account.userId));
  await expect(verifyCode(deps, auth, origin, proof)).rejects.toMatchObject({
    code: "unauthorized",
  });
  const [record] = await t.db
    .select()
    .from(clientProfile)
    .where(eq(clientProfile.userId, account.userId));
  expect(record?.deletedAt).toBeTruthy();
});
