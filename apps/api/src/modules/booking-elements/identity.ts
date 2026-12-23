import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { BookingCodeRequest, BookingCodeVerification } from "@sob/contracts";
import { clientProfile, user } from "@sob/db";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { AppDeps } from "../../app";
import { createAccount } from "../../auth/accounts";
import { type Auth, SIGN_IN_CODE_SECONDS } from "../../auth/auth";
import type { Principal } from "../../auth/principal";
import { valkeySecondaryStorage } from "../../auth/secondary-storage";
import { DomainError } from "../../errors";
import { resolveNotificationEmail } from "../../notifications/email-delivery";

const SESSION_SECONDS = 30 * 60;
const MAX_ATTEMPTS = 5;
const unauthorized = () =>
  new DomainError("unauthorized", "Invalid or expired booking verification");
const unavailable = () =>
  new DomainError("email_unavailable", "Booking verification email unavailable");

function digest(deps: AppDeps, ...values: string[]) {
  return createHmac("sha256", deps.config.auth.secret)
    .update(JSON.stringify(["nileo.booking-elements.v1", ...values]))
    .digest("base64url");
}

const prefix = (deps: AppDeps) => deps.config.valkeyKeyPrefix + "booking-elements:";
const challengeKey = (deps: AppDeps, origin: string, id: string) =>
  prefix(deps) + "code:" + digest(deps, "challenge", origin, id);
const tokenKey = (deps: AppDeps, origin: string, token: string) =>
  prefix(deps) + "client:" + digest(deps, "client", origin, token);

async function store<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch {
    throw new DomainError("busy", "Booking verification unavailable");
  }
}

// Give every address the same challenge response. Check eligibility only after proving control.
export async function requestCode(deps: AppDeps, origin: string, input: BookingCodeRequest) {
  const email = input.email.trim().toLowerCase();
  const storage = valkeySecondaryStorage(deps.valkey, prefix(deps));
  const recipient = digest(deps, "send", email);
  if (
    (await store(() => storage.increment("minute:" + recipient, 60))) > 1 ||
    (await store(() => storage.increment("hour:" + recipient, 3600))) > 5
  )
    throw new DomainError("rate_limited", "Too many booking codes requested");
  const provider = await resolveNotificationEmail(
    deps.db,
    deps.config.notifications,
    deps.emailProvider ?? null,
    deps.emailFetch,
  );
  if (!provider) throw unavailable();
  const challengeId = randomUUID();
  const code = randomInt(1_000_000).toString().padStart(6, "0");
  const key = challengeKey(deps, origin, challengeId);
  const challenge = {
    email,
    name: input.name,
    proof: digest(deps, "otp", origin, challengeId, code),
    attempts: MAX_ATTEMPTS,
  };
  await store(() => deps.valkey.set(key, JSON.stringify(challenge), "EX", SIGN_IN_CODE_SECONDS));
  const host = new URL(origin).host;
  const spanish = input.locale === "es";
  const subject = spanish ? "Código para tu reserva" : "Your booking code";
  const text = spanish
    ? `Tu código para reservar en ${host} es ${code}. Caduca en 10 minutos. No lo compartas. Si no lo has solicitado, ignora este correo.`
    : `Your booking code for ${host} is ${code}. It expires in 10 minutes. Do not share it. If you did not request it, ignore this email.`;
  try {
    await provider.send({
      to: email,
      subject,
      text,
      html: `<p>${text}</p>`,
      idempotencyKey: "booking-code-" + challengeId,
    });
  } catch {
    await store(() => deps.valkey.del(key));
    throw unavailable();
  }
  return { challengeId };
}

// A correct code is consumed once. Concurrent wrong guesses share one attempt budget and expiry.
const consume = `
local raw=redis.call('GET',KEYS[1])
if not raw then return nil end
local item=cjson.decode(raw)
if item.proof==ARGV[1] then
  redis.call('DEL',KEYS[1])
  return raw
end
item.attempts=item.attempts-1
if item.attempts<=0 then redis.call('DEL',KEYS[1])
else redis.call('SET',KEYS[1],cjson.encode(item),'KEEPTTL') end
return nil
`;

// Even a role change followed by a reversal invalidates the previous grant.
const revision = sql<string>`"user".xmin::text`;
async function activeClient(deps: AppDeps, userId: string, ...conditions: SQL[]) {
  const [row] = await deps.db
    .select({
      userId: user.id,
      email: user.email,
      name: user.name,
      clientId: clientProfile.id,
      revision,
    })
    .from(user)
    .innerJoin(clientProfile, eq(clientProfile.userId, user.id))
    .where(
      and(
        eq(user.id, userId),
        ...conditions,
        eq(user.role, "client"),
        eq(user.emailVerified, true),
        isNull(clientProfile.deletedAt),
        isNull(clientProfile.mergedIntoId),
      ),
    );
  if (!row) throw unauthorized();
  return row;
}

export async function verifyCode(
  deps: AppDeps,
  auth: Auth,
  origin: string,
  input: BookingCodeVerification,
) {
  const key = challengeKey(deps, origin, input.challengeId);
  const proof = digest(deps, "otp", origin, input.challengeId, input.code);
  const raw = await store(() => deps.valkey.send("EVAL", [consume, "1", key, proof]));
  if (typeof raw !== "string") throw unauthorized();
  const { email, name } = JSON.parse(raw) as { email: string; name: string };
  const [existing] = await deps.db.select({ id: user.id }).from(user).where(eq(user.email, email));
  if (!existing && deps.config.auth.disablePublicSignup) throw unauthorized();
  const userId =
    existing?.id ??
    (
      await createAccount(
        { auth, db: deps.db },
        { role: "client", name, email, emailVerified: true },
      )
    ).userId;
  const client = await activeClient(deps, userId, eq(user.email, email));
  const grant = { userId, clientId: client.clientId, revision: client.revision };
  const token = randomBytes(32).toString("base64url");
  await store(() =>
    deps.valkey.set(tokenKey(deps, origin, token), JSON.stringify(grant), "EX", SESSION_SECONDS),
  );
  return { token };
}

export async function clientForToken(
  deps: AppDeps,
  origin: string,
  token: string,
): Promise<Principal> {
  const raw = await store(() => deps.valkey.get(tokenKey(deps, origin, token)));
  if (!raw) throw unauthorized();
  const identity = JSON.parse(raw) as { userId: string; clientId: string; revision: string };
  const { userId, clientId, email, name } = await activeClient(
    deps,
    identity.userId,
    eq(clientProfile.id, identity.clientId),
    eq(revision, identity.revision),
  );
  return { userId, clientId, email, name, role: "client", staffId: null };
}
