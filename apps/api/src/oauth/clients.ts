import {
  APP_CLIENT_ID,
  APP_REDIRECT_URIS,
  APP_SIGN_IN_SCOPE,
  DESKTOP_CLIENT_ID,
  DESKTOP_SIGN_IN_SCOPE,
  MCP_SCOPES,
} from "@sob/contracts";
import { type Database, oauthClient, oauthClientResource, oauthResource } from "@sob/db";
import type { AppConfig } from "../config";
import { appResource } from "./app";
import { desktopResource } from "./desktop";

/**
 * Seeds the rows the authorization server needs to exist: the protected resource (the MCP
 * endpoint, so the token audience is a known resource) and the first-party public clients that
 * cannot use dynamic registration because their id and redirect policy are fixed by the product.
 * Better Auth also seeds its configured resources. The production entry point inserts them
 * first with ON CONFLICT, so concurrent API replicas never race the plugin's initializer.
 *
 * The desktop app is a native public client: no secret, PKCE required, and a loopback redirect
 * (RFC 8252 section 7.3) where Better Auth lets the port vary at request time. The Nileo app is
 * the same kind of client and also registers the private-use scheme `citame://` (RFC 8252
 * section 7.1), matched exactly. Consent is still required for both: a link that opens the
 * authorize URL must never mint a code silently.
 */
export async function ensureOAuthSeeds(db: Database, config: AppConfig): Promise<void> {
  const now = new Date();
  await db
    .insert(oauthResource)
    .values({
      id: Bun.randomUUIDv7(),
      identifier: config.oauth.mcpResource,
      name: "Nileo MCP server",
      allowedScopes: [...MCP_SCOPES],
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: oauthResource.identifier,
      set: { name: "Nileo MCP server", allowedScopes: [...MCP_SCOPES] },
    });
  // Each first-party native client gets its own audience, so a token for one is never valid
  // for the other.
  await seedNativeClient(db, now, {
    clientId: DESKTOP_CLIENT_ID,
    name: "Nileo Desktop",
    resource: desktopResource(config.auth.baseURL),
    resourceName: "Nileo Desktop",
    redirectUris: ["http://127.0.0.1/callback"],
    scopes: [DESKTOP_SIGN_IN_SCOPE, "offline_access"],
    grantTypes: ["authorization_code", "refresh_token"],
  });
  // The Nileo app (ADR 0033) needs no refresh token: after enrollment it renews its access
  // with a signed device proof. Phones come back through the custom scheme, desktops through
  // a loopback port.
  await seedNativeClient(db, now, {
    clientId: APP_CLIENT_ID,
    name: "Nileo app",
    resource: appResource(config.auth.baseURL),
    resourceName: "Nileo app",
    redirectUris: [...APP_REDIRECT_URIS],
    scopes: [APP_SIGN_IN_SCOPE],
    grantTypes: ["authorization_code"],
  });
}

async function seedNativeClient(
  db: Database,
  now: Date,
  client: {
    clientId: string;
    name: string;
    resource: string;
    resourceName: string;
    redirectUris: string[];
    scopes: string[];
    grantTypes: string[];
  },
) {
  const { resource, scopes, grantTypes } = client;
  await db
    .insert(oauthResource)
    .values({
      id: Bun.randomUUIDv7(),
      identifier: resource,
      name: client.resourceName,
      allowedScopes: scopes,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: oauthResource.identifier,
      set: { name: client.resourceName, allowedScopes: scopes },
    });
  await db
    .insert(oauthClient)
    .values({
      id: Bun.randomUUIDv7(),
      clientId: client.clientId,
      name: client.name,
      redirectUris: client.redirectUris,
      scopes,
      grantTypes,
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      applicationType: "native",
      requirePKCE: true,
      skipConsent: false,
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: oauthClient.clientId,
      set: { name: client.name, scopes, grantTypes, requirePKCE: true, skipConsent: false },
    });
  await db
    .insert(oauthClientResource)
    .values({
      id: Bun.randomUUIDv7(),
      clientId: client.clientId,
      resourceId: resource,
      createdAt: now,
    })
    .onConflictDoNothing({
      target: [oauthClientResource.clientId, oauthClientResource.resourceId],
    });
}
