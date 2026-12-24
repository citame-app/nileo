import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";

/** Firebase service account fields the FCM HTTP v1 sender needs. */
export interface FcmConfig {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  privateKeyId?: string;
  tokenUri: string;
}

/** Token-based (.p8) APNs authentication. */
export interface ApnsConfig {
  key: string;
  keyId: string;
  teamId: string;
  bundleId: string;
  environment: "production" | "sandbox";
}

/** Providers the server can push through; neither set means push is off. */
export interface PushConfig {
  fcm?: FcmConfig;
  apns?: ApnsConfig;
}

const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";

const fail = (name: string, problem: string): never => {
  throw new Error(`Invalid environment configuration:\n  - ${name}: ${problem}`);
};

/** A value that is either inline content (recognised by `looksInline`) or a path to a file. */
function inlineOrFile(name: string, value: string, looksInline: (v: string) => boolean) {
  const trimmed = value.trim();
  if (looksInline(trimmed)) return trimmed;
  try {
    return readFileSync(trimmed, "utf8").trim();
  } catch {
    return fail(name, `cannot read ${trimmed}`);
  }
}

function parseFcm(value: string): FcmConfig {
  const name = "FCM_SERVICE_ACCOUNT";
  const raw = inlineOrFile(name, value, (v) => v.startsWith("{"));
  let account: Record<string, unknown>;
  try {
    account = JSON.parse(raw);
  } catch {
    return fail(name, "not valid JSON (use the service account JSON or a path to it)");
  }
  const text = (key: string) => (typeof account[key] === "string" ? (account[key] as string) : "");
  if (text("type") !== "service_account") fail(name, "not a service account key");
  if (!text("project_id") || !text("client_email") || !text("private_key"))
    fail(name, "project_id, client_email and private_key are required");
  try {
    if (createPrivateKey(text("private_key")).asymmetricKeyType !== "rsa") throw new Error();
  } catch {
    fail(name, "private_key is not an RSA private key");
  }
  const tokenUri = text("token_uri") || GOOGLE_TOKEN_URI;
  if (!tokenUri.startsWith("https://")) fail(name, "token_uri must be an https URL");
  return {
    projectId: text("project_id"),
    clientEmail: text("client_email"),
    privateKey: text("private_key"),
    privateKeyId: text("private_key_id") || undefined,
    tokenUri,
  };
}

function parseApns(env: Record<string, string | undefined>): ApnsConfig | undefined {
  const fields = [env.APNS_KEY, env.APNS_KEY_ID, env.APNS_TEAM_ID];
  if (!fields.some(Boolean)) return undefined;
  if (!fields.every(Boolean))
    fail("APNS_*", "set APNS_KEY, APNS_KEY_ID and APNS_TEAM_ID together, or none of them");
  const key = inlineOrFile("APNS_KEY", env.APNS_KEY as string, (v) => v.startsWith("-----BEGIN"));
  try {
    if (createPrivateKey(key).asymmetricKeyType !== "ec") throw new Error();
  } catch {
    fail("APNS_KEY", "not a .p8 (EC P-256) private key");
  }
  const keyId = (env.APNS_KEY_ID as string).trim();
  const teamId = (env.APNS_TEAM_ID as string).trim();
  if (!/^[A-Z0-9]{10}$/.test(keyId)) fail("APNS_KEY_ID", "10 uppercase letters or digits");
  if (!/^[A-Z0-9]{10}$/.test(teamId)) fail("APNS_TEAM_ID", "10 uppercase letters or digits");
  const bundleId = env.APNS_BUNDLE_ID?.trim() || "app.citame";
  if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(bundleId))
    fail("APNS_BUNDLE_ID", "a reverse-DNS bundle identifier such as app.citame");
  const environment = env.APNS_ENVIRONMENT?.trim() || "production";
  if (environment !== "production" && environment !== "sandbox")
    fail("APNS_ENVIRONMENT", "production or sandbox");
  return {
    key,
    keyId,
    teamId,
    bundleId,
    environment: environment as ApnsConfig["environment"],
  };
}

/**
 * Reads the optional push provider settings. Validates the keys at start-up (format and key
 * type) without any network request, so a typo fails the boot instead of every delivery.
 */
export function parsePushConfig(env: Record<string, string | undefined>): PushConfig {
  const fcm = env.FCM_SERVICE_ACCOUNT?.trim() ? parseFcm(env.FCM_SERVICE_ACCOUNT) : undefined;
  return { fcm, apns: parseApns(env) };
}
