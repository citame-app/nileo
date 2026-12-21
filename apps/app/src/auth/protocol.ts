/**
 * The app's sign-in protocol (ADR 0033), as plain functions of their inputs:
 *
 * 1. The browser signs the user in at the salon's Nileo (`/api/auth/oauth2/authorize`, PKCE).
 * 2. The code becomes a one-time OAuth access token for the app's audience (`/oauth2/token`).
 * 3. That token links the device's Ed25519 public key (`/api/auth/app/link`): a device id.
 * 4. From then on the device asks for short-lived access tokens with a signed proof
 *    (`/api/auth/app/token`), and unlinks itself with one (`/api/auth/app/revoke`).
 */
import {
  LOOPBACK_CALLBACK_PATH,
  OAUTH_CLIENT_ID,
  OAUTH_REDIRECT_URI,
  OAUTH_SCOPE,
} from "../config";

/** The audience of the app's tokens, which every proof names. */
export const appResource = (server: string) => `${server}/api/auth/app`;

/** First line of every proof the app signs: a proof for another client never verifies for it. */
export const PROOF_CONTEXT = "citame-app-v1";

export type ProofAction = "token" | "revoke";

/** The text a device proof signs, one field per line. */
export function proofMessage(input: {
  server: string;
  deviceId: string;
  action: ProofAction;
  issuedAt: number;
  nonce: string;
}): string {
  return [
    PROOF_CONTEXT,
    appResource(input.server),
    input.deviceId,
    input.action,
    String(input.issuedAt),
    input.nonce,
  ].join("\n");
}

/**
 * The redirect URI the desktops listen on: `http://127.0.0.1:<port>/callback` (RFC 8252 §7.3).
 * The API registers `http://127.0.0.1/callback` and lets the port vary; nothing else passes.
 */
export function isLoopbackRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    /^\d+$/.test(url.port) &&
    url.pathname === LOOPBACK_CALLBACK_PATH &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password
  );
}

/**
 * The authorization request. `redirectUri` is the phones' `citame://` URI unless a desktop names
 * its loopback one.
 */
export function authorizeUrl(input: {
  server: string;
  state: string;
  challenge: string;
  redirectUri?: string;
}): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: input.redirectUri ?? OAUTH_REDIRECT_URI,
    scope: OAUTH_SCOPE,
    resource: appResource(input.server),
    state: input.state,
    code_challenge: input.challenge,
    code_challenge_method: "S256",
    prompt: "login",
  });
  return `${input.server}/api/auth/oauth2/authorize?${params.toString()}`;
}

export type CallbackResult =
  | { kind: "code"; code: string }
  | { kind: "denied" }
  | { kind: "invalid" };

/**
 * The authorization server's answer in the callback `url`, sent to `redirectUri`. Anyone can
 * open a `citame://` link (or a loopback port), so only the redirect URI with the request's
 * `state` counts.
 */
export function readCallback(
  url: string,
  state: string,
  redirectUri: string = OAUTH_REDIRECT_URI,
): CallbackResult {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: "invalid" };
  }
  const expected = new URL(redirectUri);
  if (
    parsed.protocol !== expected.protocol ||
    parsed.host !== expected.host ||
    parsed.pathname !== expected.pathname
  )
    return { kind: "invalid" };
  if (parsed.searchParams.get("state") !== state) return { kind: "invalid" };
  if (parsed.searchParams.get("error")) return { kind: "denied" };
  const code = parsed.searchParams.get("code");
  return code ? { kind: "code", code } : { kind: "invalid" };
}

/** The form that trades the code for the one-time enrollment token. */
export function codeExchangeBody(input: {
  server: string;
  code: string;
  verifier: string;
  redirectUri?: string;
}) {
  return new URLSearchParams({
    grant_type: "authorization_code",
    client_id: OAUTH_CLIENT_ID,
    code: input.code,
    redirect_uri: input.redirectUri ?? OAUTH_REDIRECT_URI,
    code_verifier: input.verifier,
    resource: appResource(input.server),
  }).toString();
}
