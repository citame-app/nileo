import { z } from "zod";
import type { UserRole } from "./auth";
import { idSchema } from "./common";

/**
 * OAuth scopes of the authorization server (ADR 0009). A scope caps what a token may do; the
 * user's role caps what any token of that user may do. The effective permission is the
 * intersection, evaluated on every MCP call.
 */
export const MCP_MANAGEMENT_SCOPES = [
  "operations:read",
  "schedule:write",
  "clients:write",
  "catalog:write",
  "stock:write",
  "sales:write",
  "billing:write",
  "cash:write",
  "commissions:write",
  "settings:write",
] as const;
export const DESKTOP_SIGN_IN_SCOPE = "desktop:sign-in";
/** Sign-in scope of the Nileo app (ADR 0033). Only the pre-registered `sob-app` client holds it. */
export const APP_SIGN_IN_SCOPE = "app:sign-in";
export const MCP_SCOPES = [
  "mcp:read",
  "mcp:book",
  "schedule:read",
  ...MCP_MANAGEMENT_SCOPES,
  "offline_access",
] as const;
export const OAUTH_SCOPES = [...MCP_SCOPES, DESKTOP_SIGN_IN_SCOPE, APP_SIGN_IN_SCOPE] as const;
export const isManagementScope = (scope: OAuthScope) =>
  MCP_MANAGEMENT_SCOPES.some((management) => scope === management);
export const oauthScopeSchema = z.enum(OAUTH_SCOPES);
export type OAuthScope = z.infer<typeof oauthScopeSchema>;

export function mcpScopeAllowedForRole(role: UserRole, scope: OAuthScope): boolean {
  if (scope === "billing:write") return role === "owner";
  if (role !== "client") return true;
  return scope !== "schedule:read" && !isManagementScope(scope);
}

/** Splits a space-separated scope string, keeping known scopes once, in order. */
export function parseScopes(value: string | null | undefined): OAuthScope[] {
  const seen = new Set<OAuthScope>();
  for (const part of (value ?? "").split(/\s+/)) {
    const parsed = oauthScopeSchema.safeParse(part);
    if (parsed.success) seen.add(parsed.data);
  }
  return [...seen];
}

/** First-party public client of the desktop app, pre-registered at startup. */
export const DESKTOP_CLIENT_ID = "sob-desktop";
/** First-party public client of the Nileo app (Native Shell, ADR 0033), pre-registered at startup. */
export const APP_CLIENT_ID = "sob-app";
/** Redirect URIs registered for `sob-app`: phones use the custom scheme, desktops a loopback port. */
export const APP_REDIRECT_URIS = ["citame://oauth/callback", "http://127.0.0.1/callback"] as const;
/** Prefix of the short-lived device access tokens: `cd1.` for Nileo Desktop, `ca1.` for the app. */
export const DESKTOP_DEVICE_TOKEN_PREFIX = "cd1.";
export const APP_DEVICE_TOKEN_PREFIX = "ca1.";

export const desktopWorkspaceSchema = z.enum([
  "waitlist",
  "clients",
  "services",
  "staff",
  "resources",
  "sales",
  "transactions",
  "inventory",
  "benefits",
  "reports",
  "commissions",
  "marketing",
  "reputation",
  "settings",
  "intake_forms",
  "whatsapp",
]);
export type DesktopWorkspace = z.infer<typeof desktopWorkspaceSchema>;
export const desktopWorkspacesResponseSchema = z.object({
  workspaces: z.array(desktopWorkspaceSchema),
});
export type DesktopWorkspacesResponse = z.infer<typeof desktopWorkspacesResponseSchema>;
export const desktopReceiptDestinationSchema = z.strictObject({
  receipt: idSchema,
  bankPayment: idSchema.optional(),
});

/** Routes supported by the desktop client and exposed through the same-origin proxy. */
export const DESKTOP_PROXY_ROUTE =
  /^\/(?:me(?:\/(?:desktop-workspaces|appearance))?|sync\/(?:pull|push|stream)|intake\/requirements|admin\/whatsapp\/(?:desk|templates|rules\/reviewed|disconnect\/reviewed)|admin\/rewards\/(?:policy\/reviewed|stamps\/(?:program|clients\/[\da-f-]+|cards(?:\/[\da-f-]+)?|notices(?:\/read)?|bulk(?:\/preview)?)|promotions(?:\/[\da-f-]+)?|clients(?:\/[\da-f-]+(?:\/adjustments)?)?)|admin\/marketing\/(?:capabilities|usage|overview|templates|campaigns\/comparison|campaigns(?:\/[\da-f-]+(?:\/(?:preview|deliveries|queue|cancel|test-(?:email|sms)))?)?)|admin\/gift-cards(?:\/(?:check|replica|eligible-services|offers(?:\/[\da-f-]+)?)|\/[\da-f-]+(?:\/(?:movements|code|expiry|reissue))?)?|admin\/peak-prices|admin\/desk\/operators|admin\/time-clock(?:\/(?:clock-in|clock-out|entries(?:\/export)?))?|admin\/messages(?:\/[\da-f-]+(?:\/read)?)?|admin\/fiscal\/(?:settings|certificate|invoices|checkouts\/[\da-f-]+(?:\/full)?)|admin\/chain\/(?:overview|settlement|centres)|admin\/email-delivery(?:\/test-reviewed)?|admin\/settings\/(?:brand(?:\/logo\/[\da-f-]+)?|booking-policy\/reviewed|desktop|inventory-numbering(?:\/(?:orders|receipts))?|profile\/images(?:\/[\da-f-]+\/[\da-f-]+)?)|admin\/intake-forms(?:\/[\da-f-]+(?:\/(?:publish|archive))?)?|admin\/clients\/(?:segments|ids|export|import(?:\/preview)?)|admin\/clients\/[\da-f-]+\/(?:booking-invitation|controls|lifetime|photos(?:\/[\da-f-]+(?:\/image)?)?|intake(?:\/(?:catalog|[\da-f-]+))?)|appointments\/(?:calendar|group|peak-price|combination-availability|desktop-booking|desktop-(?:series|visits)(?:\/preview)?|pending-approvals|[\da-f-]+\/(?:context|approval))|admin\/portfolio(?:\/[\da-f-]+(?:\/(?:image|publish|unpublish|remove))?)?|admin\/services\/(?:reviewed|[\da-f-]+\/(?:resources\/)?reviewed)|admin\/staff-accounts|admin\/accounts\/(?:lookup|role\/reviewed)|admin\/staff\/(?:portrait-directory|[\da-f-]+(?:\/(?:portrait(?:\/publication)?|date-shifts(?:\/preview)?|working-hours|capacity|(?:access|account-role)\/reviewed))?)|admin\/accounting\/(?:commission-defaults|sales|statement-scope|appointment-profitability(?:\/(?:export|[\da-f-]+\/costs))?|staff\/[\da-f-]+\/(?:statement|(?:policy|payouts)\/reviewed))|admin\/reports\/(?:summary|clients|client-ranking(?:\/export)?|clients-at-risk|staff-work|trend|fiscal|tips|staff-methods|discounts|receivables|outcomes(?:\/export)?)|admin\/reviews(?:\/summary|\/requests(?:\/automatic|\/[\da-f-]+\/email)?|\/[\da-f-]+\/(?:moderation|reply))?|admin\/passes(?:\/(?:eligible|refund-quote))?|admin\/benefit-plans(?:\/[\da-f-]+)?|admin\/notifications\/inbox(?:\/archive)?|admin\/waitlist\/desk(?:\/policy|\/[\da-f-]+\/(?:cancel|accept|decline))?|admin\/inventory\/(?:facets|internal-use|returns|warehouse-stock|stock-takes(?:\/[\da-f-]+(?:\/(?:finish|delete))?)?|(?:transfers|stock-adjustments)\/[\da-f-]+|(?:orders|suppliers|receipts|warehouses)(?:\/[\da-f-]+)?|classifications(?:\/[\da-f-]+(?:\/logo\/[\da-f-]+)?)?|movements(?:\/export)?|products(?:\/(?:report|export|bulk|[\da-f-]+(?:\/(?:package-content|movements|history|photo\/[\da-f-]+))?))?)|admin\/commerce\/(?:unpaid|capabilities|catalog-price|counter-methods(?:\/[\da-f-]+(?:\/terminal(?:\/test)?)?)?|payment-hooks(?:\/[\da-f-]+(?:\/(?:test|deliveries\/[\da-f-]+\/retry))?)?|terminal-charges\/[\da-f-]+\/(?:cancel|record|resolve)|cancellation-fees(?:\/[\da-f-]+\/(?:checkout|waive))?|payments\/[\da-f-]+\/(?:refunds|reconcile)|refunds\/[\da-f-]+\/(?:cancel|execute|reconcile)|appointments\/[\da-f-]+\/imported-(?:price|settlement|partial-payment|unpaid)|visits\/[\da-f-]+\/(?:checkouts|payments|terminal-charges)|checkouts(?:\/[\da-f-]+(?:\/(?:payments|prices|void|revise|terminal-charges(?:\/current)?|email|attribution|reward(?:\/(?:quote|return))?))?)?|cash-sessions(?:\/(?:current|drawers|adjust|[\da-f-]+\/(?:close|reopen)))?|payouts(?:\/(?:reconciliation|po_[A-Za-z0-9]+\/transactions))?))(?:\?|$)/;

export const oauthConnectionIdSchema = z.string().min(1).max(512);
export const oauthConnectionsSchema = z.object({
  connections: z.array(
    z.object({
      clientId: oauthConnectionIdSchema,
      name: z.string().nullable(),
      scopes: z.array(oauthScopeSchema),
      updatedAt: z.iso.datetime(),
    }),
  ),
});

/** Which first-party client a linked device belongs to. */
export const linkedDeviceKindSchema = z.enum(["desktop", "app"]);
export type LinkedDeviceKind = z.infer<typeof linkedDeviceKindSchema>;

/** `GET /me/desktop-devices`: every Nileo Desktop and Nileo app device linked to the account. */
export const desktopDevicesSchema = z.object({
  devices: z.array(
    z.object({
      id: z.uuid(),
      kind: linkedDeviceKindSchema,
      label: z.string(),
      linkedAt: z.iso.datetime(),
      lastSeenAt: z.iso.datetime(),
    }),
  ),
});

const base64url = /^[A-Za-z0-9_-]+$/;
/**
 * `POST /api/auth/{desktop,app}/link` body, sent with the OAuth access token of the code exchange.
 * `publicKey` is the raw 32-byte Ed25519 public key, base64url without padding (43 characters).
 */
export const deviceLinkRequestSchema = z.object({
  label: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  publicKey: z.string().length(43).regex(base64url),
});
export type DeviceLinkRequest = z.infer<typeof deviceLinkRequestSchema>;
/**
 * Signed proof of key ownership (`POST /api/auth/{desktop,app}/token` and `/revoke`). `nonce` is
 * 32 random bytes and `signature` the 64-byte Ed25519 signature, both base64url without padding;
 * `issuedAt` is Unix seconds and must be within 120 seconds of the server clock.
 */
export const deviceProofSchema = z.object({
  deviceId: z.uuid(),
  issuedAt: z.number().int(),
  nonce: z.string().length(43).regex(base64url),
  signature: z.string().length(86).regex(base64url),
});
export type DeviceProof = z.infer<typeof deviceProofSchema>;
/** `POST /api/auth/{desktop,app}/token` response. */
export const deviceAccessTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  token_type: z.literal("Bearer"),
});
export type DeviceAccessTokenResponse = z.infer<typeof deviceAccessTokenResponseSchema>;

export const desktopDeviceLinkResponseSchema = z.object({ deviceId: z.uuid() });
/** `POST /api/auth/app/link` response: the same shape as the desktop link. */
export const appDeviceLinkResponseSchema = desktopDeviceLinkResponseSchema;
export const oauthConsentResponseSchema = z.object({ url: z.url() });
export const oauthAccessTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
});
