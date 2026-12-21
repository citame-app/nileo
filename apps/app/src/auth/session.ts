/**
 * The signed-in device: which salon it signed in to, its device id, and the short-lived access
 * tokens it asks for with its key. The private key stays in `citame-native` (the system's secure
 * store); the server and device id are not secrets and live in the app's storage.
 */
import {
  appDeviceLinkResponseSchema,
  deviceAccessTokenResponseSchema,
  oauthAccessTokenResponseSchema,
} from "@sob/contracts";
import { DeviceKey, Loopback } from "citame-native";
import { openUrl, platform, Storage, signal } from "nsh";
import { t } from "nsh/i18n";
import { OAuth2 } from "nsh-oauth2";
import { OAUTH_REDIRECT_URI, usesLoopbackSignIn } from "../config";
import { createPkce, randomToken } from "./pkce";
import {
  appResource,
  authorizeUrl,
  codeExchangeBody,
  isLoopbackRedirect,
  type ProofAction,
  proofMessage,
  readCallback,
} from "./protocol";

export interface Account {
  /** The salon's Nileo, an origin. */
  server: string;
  deviceId: string;
}

const ACCOUNT_KEY = "citame.account";
const LAST_SERVER_KEY = "citame.lastServer";
/** Renew this long before the token expires, so a request never carries one about to lapse. */
const EXPIRY_MARGIN_MS = 60_000;

/** `undefined` while the stored account is read at launch, `null` when signed out. */
export const account = signal<Account | null | undefined>(undefined);

/**
 * Why the app signed itself out, for the sign-in screen to say: the device was disconnected
 * (from the web, or the account removed: the API answers 404), or the account lost its access to
 * the centre (403). Cleared by the next sign-in. A 401 never signs out: the API refuses a proof
 * whose time is off by more than two minutes (`clockSkewed`), and the key must survive that.
 */
export type SignedOutReason = "revoked" | "no_access";
export const signedOutReason = signal<SignedOutReason | null>(null);

/**
 * Whether the salon's Nileo answered the last time the app asked it for a token: false while
 * it cannot be reached (the device is online but the server is down or unreachable).
 */
export const serverReachable = signal(true);

/**
 * Whether the server refused the device's proof (401) even after correcting for the server's
 * clock: most likely the device's date and time are wrong. The key is kept; the banner says so.
 */
export const clockSkewed = signal(false);

let access: { token: string; expiresAt: number } | null = null;
/** The renewal in flight, for the account it was started for. */
let renewing: { account: Account; token: Promise<string | null> } | null = null;
/** Server time minus this device's, in ms, learnt from a refused proof's `Date` header. */
let clockOffsetMs = 0;
/** A request to the salon's Nileo gives up after this long (a hung connection never wedges). */
const REQUEST_TIMEOUT_MS = 20_000;
/** A difference with the server's clock worth correcting (its window is ±120 s). */
const SKEW_TOLERANCE_MS = 30_000;

export class SignInError extends Error {
  override readonly name = "SignInError";
  constructor(
    readonly reason: "cancelled" | "denied" | "network" | "not_staff" | "server" | "unavailable",
    message?: string,
  ) {
    super(message ?? reason);
  }
}

function parseAccount(raw: string | null): Account | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Account>;
    return typeof value.server === "string" && typeof value.deviceId === "string"
      ? { server: value.server, deviceId: value.deviceId }
      : null;
  } catch {
    return null;
  }
}

/** Reads the account kept from the last launch. */
export async function restore(): Promise<void> {
  account.set(parseAccount(await Storage.getItem(ACCOUNT_KEY)));
}

export const lastServer = () => Storage.getItem(LAST_SERVER_KEY);

async function postJson(url: string, body: unknown, authorization?: string): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify(body),
      signal: abort.signal,
    });
  } catch (error) {
    throw new SignInError("network", String(error));
  } finally {
    clearTimeout(timer);
  }
}

async function proof(current: Account, action: ProofAction) {
  const issuedAt = Math.floor((Date.now() + clockOffsetMs) / 1000);
  const nonce = randomToken(32);
  const signature = await DeviceKey.sign(
    current.server,
    proofMessage({ server: current.server, deviceId: current.deviceId, action, issuedAt, nonce }),
  );
  return { deviceId: current.deviceId, issuedAt, nonce, signature };
}

function deviceLabel(): string {
  const names: Record<string, string> = {
    ios: "iPhone",
    android: "Android",
    macos: "Mac",
    windows: "Windows",
    linux: "Linux",
  };
  return `Nileo · ${names[platform.os] ?? platform.os}`;
}

/** The browser's sign-in on a phone: the system's sheet, back through the `citame://` scheme. */
async function phoneAuthorization(url: string): Promise<string | null> {
  try {
    return await OAuth2.openAuthSession({ url, callbackScheme: "citame", ephemeral: true });
  } catch (error) {
    throw new SignInError("unavailable", String(error));
  }
}

/**
 * The browser's sign-in on a desktop (RFC 8252 §7.3): a one-shot listener on `127.0.0.1`
 * whose `http://127.0.0.1:<port>/callback` the request names, then the default browser.
 */
async function desktopAuthorization(
  url: (redirectUri: string) => string,
  state: string,
): Promise<{ callback: string | null; redirectUri: string }> {
  let redirectUri: string;
  try {
    redirectUri = await Loopback.listen();
  } catch (error) {
    throw new SignInError("unavailable", String(error));
  }
  if (!isLoopbackRedirect(redirectUri)) {
    await Loopback.close();
    throw new SignInError("unavailable", `Unexpected redirect ${redirectUri}`);
  }
  let opened: boolean;
  try {
    opened = (await openUrl(url(redirectUri))).opened;
  } catch (error) {
    await Loopback.close();
    throw new SignInError("unavailable", String(error));
  }
  if (!opened) {
    await Loopback.close();
    throw new SignInError("unavailable", "No browser opened the sign-in page");
  }
  const callback = await Loopback.wait(state, {
    title: "Nileo",
    done: t("platform.signIn.browserDone"),
    invalid: t("platform.signIn.browserInvalid"),
  });
  return { callback, redirectUri };
}

/**
 * Signs in to `server` in the system's sign-in page and links this device. Resolves once the
 * device can ask for access tokens; rejects with a `SignInError`.
 */
export async function signIn(server: string): Promise<void> {
  const state = randomToken(24);
  const pkce = await createPkce();
  const url = (redirectUri: string) =>
    authorizeUrl({ server, state, challenge: pkce.challenge, redirectUri });
  let callback: string | null;
  let redirectUri = OAUTH_REDIRECT_URI;
  if (usesLoopbackSignIn(platform.os)) {
    ({ callback, redirectUri } = await desktopAuthorization(url, state));
  } else {
    callback = await phoneAuthorization(url(redirectUri));
  }
  if (callback === null) throw new SignInError("cancelled");
  const result = readCallback(callback, state, redirectUri);
  if (result.kind === "denied") throw new SignInError("denied");
  if (result.kind === "invalid") throw new SignInError("server", "Unexpected sign-in answer");

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(`${server}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: codeExchangeBody({ server, code: result.code, verifier: pkce.verifier, redirectUri }),
    });
  } catch (error) {
    throw new SignInError("network", String(error));
  }
  if (!tokenResponse.ok) throw new SignInError("server", `token ${tokenResponse.status}`);
  const enrollment = oauthAccessTokenResponseSchema.parse(await tokenResponse.json());

  // The key is made (or kept) per salon; the server keeps its public half for this device.
  const publicKey = await DeviceKey.publicKey(server);
  const link = await postJson(
    `${server}/api/auth/app/link`,
    { label: deviceLabel(), publicKey },
    `Bearer ${enrollment.access_token}`,
  );
  if (link.status === 403) throw new SignInError("not_staff");
  if (!link.ok) throw new SignInError("server", `link ${link.status}`);
  const { deviceId } = appDeviceLinkResponseSchema.parse(await link.json());

  const signedIn: Account = { server, deviceId };
  await Storage.setItem(ACCOUNT_KEY, JSON.stringify(signedIn));
  await Storage.setItem(LAST_SERVER_KEY, server);
  access = null;
  renewing = null;
  clockOffsetMs = 0;
  signedOutReason.set(null);
  serverReachable.set(true);
  clockSkewed.set(false);
  account.set(signedIn);
}

/** Stops waiting for the browser (the desktops cannot tell when the user closed it). */
export const cancelSignIn = () =>
  usesLoopbackSignIn(platform.os) ? Loopback.close() : OAuth2.closeAuthSession();

async function requestToken(current: Account): Promise<Response> {
  try {
    return await postJson(`${current.server}/api/auth/app/token`, await proof(current, "token"));
  } catch (error) {
    if (error instanceof SignInError && error.reason === "network") serverReachable.set(false);
    throw error;
  }
}

/**
 * Learns the server's clock from a response's `Date` header; true when it differs enough from
 * the one proofs were signed with to be worth another try.
 */
function learnServerClock(response: Response): boolean {
  const date = Date.parse(response.headers.get("date") ?? "");
  if (Number.isNaN(date)) return false;
  const offset = date - Date.now();
  if (Math.abs(offset - clockOffsetMs) < SKEW_TOLERANCE_MS) return false;
  clockOffsetMs = offset;
  return true;
}

async function renew(current: Account): Promise<string | null> {
  let response = await requestToken(current);
  // A refused proof (401): the device's clock is off (the API takes ±120 s) or the nonce was
  // seen. Sign again on the server's clock once; never forget the key for it.
  if (response.status === 401 && learnServerClock(response)) response = await requestToken(current);
  // Signed out, or signed in elsewhere, meanwhile: this answer is for an account that is gone.
  if (account() !== current) return null;
  serverReachable.set(response.status < 500);
  if (response.status === 401) {
    clockSkewed.set(true);
    throw new SignInError("server", "Device proof refused (check the device's date and time)");
  }
  // The device was unlinked (from the web, or the user lost access): this account is over.
  if (response.status === 403 || response.status === 404) {
    await forget(response.status === 403 ? "no_access" : "revoked");
    return null;
  }
  if (!response.ok) throw new SignInError("server", `token ${response.status}`);
  const body = deviceAccessTokenResponseSchema.parse(await response.json());
  if (account() !== current) return null;
  clockSkewed.set(false);
  access = { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return access.token;
}

/** The least time between two checks `refreshSession` makes. */
const REFRESH_INTERVAL_MS = 60_000;
let lastRefresh = 0;

/**
 * Checks the device with the server now (a new token): the app came back to the front, or the
 * network came back. Signs out when the device was disconnected meanwhile; says whether the
 * server answered. At most once a minute unless `force`.
 */
export async function refreshSession(force = false): Promise<boolean> {
  if (!account()) return false;
  if (!force && Date.now() - lastRefresh < REFRESH_INTERVAL_MS) return serverReachable();
  lastRefresh = Date.now();
  try {
    return (await accessToken(true)) !== null;
  } catch {
    return false;
  }
}

/**
 * An access token for the API, or null when signed out. `refresh` asks for a new one (the API
 * refused the last). Concurrent callers share one renewal.
 */
export async function accessToken(refresh = false): Promise<string | null> {
  const current = account();
  if (!current) return null;
  if (!refresh && access && access.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return access.token;
  if (renewing?.account !== current) {
    const entry = {
      account: current,
      token: renew(current).finally(() => {
        if (renewing === entry) renewing = null;
      }),
    };
    renewing = entry;
  }
  return renewing.token;
}

/** Forgets this device's account and key, without telling the server. */
async function forget(reason: SignedOutReason | null = null): Promise<void> {
  const current = account();
  access = null;
  renewing = null;
  clockOffsetMs = 0;
  lastRefresh = 0;
  signedOutReason.set(reason);
  serverReachable.set(true);
  clockSkewed.set(false);
  await Storage.removeItem(ACCOUNT_KEY);
  if (current) await DeviceKey.forget(current.server).catch(() => undefined);
  account.set(null);
}

/** Unlinks the device at the server (best effort: offline it is only forgotten here). */
export async function signOut(beforeForget?: () => Promise<void>): Promise<void> {
  const current = account();
  if (current) {
    await beforeForget?.().catch(() => undefined);
    // Best effort: neither a failed signature nor a failed request keeps the device signed in.
    try {
      await postJson(`${current.server}/api/auth/app/revoke`, await proof(current, "revoke"));
    } catch {
      // Offline, or the key is gone: forgetting it here is all that is left.
    }
  }
  await forget();
}

/** For the account screen: the audience this device's tokens are for. */
export const resourceOf = (current: Account) => appResource(current.server);
