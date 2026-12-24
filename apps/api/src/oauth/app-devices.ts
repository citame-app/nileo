import { APP_CLIENT_ID, APP_DEVICE_TOKEN_PREFIX, APP_SIGN_IN_SCOPE } from "@sob/contracts";
import type { Database } from "@sob/db";
import { type StateBackend } from "../auth/secondary-storage";
import type { AppConfig } from "../config";
import type { TokenVerifier } from "../mcp/verify";
import { appResource } from "./app";
import { createDeviceAuthority, type NativeDeviceClient } from "./desktop-devices";

/** Device access tokens of the app never outlive 15 minutes, whatever the OAuth setting. */
export const APP_ACCESS_TOKEN_MAX_SECONDS = 900;

export const isAppDeviceBearer = (header: string | undefined) =>
  /^Bearer\s+ca1\./i.test(header ?? "");

export const appDeviceClient = (config: AppConfig): NativeDeviceClient => ({
  kind: "app",
  clientId: APP_CLIENT_ID,
  scope: APP_SIGN_IN_SCOPE,
  resource: appResource(config.auth.baseURL),
  tokenPrefix: APP_DEVICE_TOKEN_PREFIX,
  proofContext: "citame-app-v1",
  secretLabel: "citame:app:access:v1",
  expiresIn: Math.min(config.oauth.accessTokenTtlSeconds, APP_ACCESS_TOKEN_MAX_SECONDS),
  legacyOAuth: false,
  passClientPrincipals: true,
});

/**
 * `/api/auth/app`: device linking and short-lived access tokens for the Nileo app (ADR 0033).
 * The same machinery as Nileo Desktop, with its own client, audience, proof context, signing
 * key and token prefix, so neither client's devices, proofs or tokens work for the other.
 */
export function createAppDevices(deps: {
  db: Database;
  valkey: StateBackend;
  config: AppConfig;
  oauth: TokenVerifier;
}) {
  const { routes, verifier } = createDeviceAuthority({
    ...deps,
    client: appDeviceClient(deps.config),
  });
  return { routes, verifier };
}
