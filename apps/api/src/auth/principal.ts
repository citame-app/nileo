import {
  APP_CLIENT_ID,
  APP_DEVICE_TOKEN_PREFIX,
  APP_SIGN_IN_SCOPE,
  DESK_OPERATOR_HEADER,
  DESKTOP_CLIENT_ID,
  DESKTOP_PROXY_ROUTE,
  DESKTOP_SIGN_IN_SCOPE,
  type StaffAccessPreset,
  type UserRole,
} from "@sob/contracts";
import { clientProfile, type Database, staffProfile, user } from "@sob/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { McpAuditSource } from "../audit";
import { clientIdentityIds } from "../client-identity";
import { DomainError } from "../errors";
import { BearerError, type LinkedDeviceAccess, type TokenVerifier } from "../mcp/verify";
import { resolveOperator } from "../modules/desk/service";
import type { Tx } from "../tx";
import type { Auth } from "./auth";

/** The replica and the account stay the device's; queued changes carry their own operator. */
const DESK_DEVICE_PATHS = new Set([
  "/me",
  "/me/desktop-workspaces",
  "/me/appearance",
  "/sync/pull",
  "/sync/push",
  "/sync/stream",
  "/admin/desk/operators",
  "/admin/desk/settings",
  "/admin/desk/unlock",
]);

/** The authenticated caller as the authorization layer sees it. */
export interface Principal {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  /** Calendar profile, when the account is (or was made) staff. */
  staffId: string | null;
  accessPreset?: StaffAccessPreset;
  /** Booking profile, when the account is a client. */
  clientId: string | null;
  clientIds?: string[];
}
export const ownsClient = (principal: Pick<Principal, "clientId" | "clientIds">, id: string) =>
  principal.clientId === id || Boolean(principal.clientIds?.includes(id));
export const ownedClientIds = (principal: Pick<Principal, "clientId" | "clientIds">) =>
  principal.clientIds ?? (principal.clientId ? [principal.clientId] : []);

export type AppEnv = {
  Variables: {
    principal: Principal;
    desktopRequest?: boolean;
    desktopDevice?: LinkedDeviceAccess;
    browserSessionId?: string;
    /** Authenticated with a Nileo app device token (ADR 0033). */
    appRequest?: boolean;
    mcpAuditSource?: McpAuditSource;
  };
};

/**
 * Resolves a principal from the database. The role is read here on every request instead of
 * trusting the cached session payload, so a role change takes effect immediately even though
 * sessions live in Valkey for days.
 */
export async function loadPrincipal(db: Database | Tx, userId: string): Promise<Principal | null> {
  const [row] = await db.select().from(user).where(eq(user.id, userId));
  if (!row) return null;

  const [staff] = await db
    .select({ id: staffProfile.id, accessPreset: staffProfile.accessPreset })
    .from(staffProfile)
    .where(and(eq(staffProfile.userId, userId), isNull(staffProfile.deletedAt)));
  let [client] = await db
    .select({ id: clientProfile.id })
    .from(clientProfile)
    .where(and(eq(clientProfile.userId, userId), isNull(clientProfile.deletedAt)));

  // Self-heal: the profile is created right after sign-up in a separate statement, so a crash
  // in between must not leave a client who can never book.
  if (row.role === "client" && !client) {
    // A profile soft-deleted by the owner still owns the unique `user_id`: restore it (history
    // included) instead of colliding with it, otherwise the login could never book again.
    const restored = await db
      .update(clientProfile)
      .set({ deletedAt: null })
      .where(eq(clientProfile.userId, userId))
      .returning({ id: clientProfile.id });
    if (restored.length === 0) {
      await db
        .insert(clientProfile)
        .values({ name: row.name, email: row.email, userId })
        .onConflictDoNothing();
    }
    [client] = await db
      .select({ id: clientProfile.id })
      .from(clientProfile)
      .where(and(eq(clientProfile.userId, userId), isNull(clientProfile.deletedAt)));
  }

  const identities = client ? await clientIdentityIds(db, client.id) : [];
  return {
    userId: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    staffId: staff?.id ?? null,
    accessPreset: staff?.accessPreset,
    clientId: client?.id ?? null,
    ...(identities.length > 1 ? { clientIds: identities } : {}),
  };
}

const appBearer = new RegExp(`^Bearer\\s+${APP_DEVICE_TOKEN_PREFIX.replace(".", "\\.")}`, "i");

/**
 * Front-desk mode: the professional who unlocked the app or the page acts, within the rights of
 * the signed-in account.
 */
async function actingPrincipal(db: Database, c: Context<AppEnv>, signedIn: Principal) {
  const operatorId = c.req.header(DESK_OPERATOR_HEADER);
  if (!operatorId || DESK_DEVICE_PATHS.has(c.req.path)) return signedIn;
  const operator = await resolveOperator(db, signedIn, operatorId);
  if (!operator) throw new DomainError("forbidden", "Unlock the front desk again");
  return operator;
}

/**
 * Requires a valid session cookie and exposes the principal as `c.get("principal")`.
 *
 * Bearer tokens: a Nileo app device token (`ca1.`) is accepted for owner and staff accounts on
 * every route a session is accepted on except `/sync`, because the routes enforce role and
 * permissions themselves. Any other bearer goes through the Nileo Desktop rules: an allowlist
 * of routes and methods.
 */
export function requireAuth(
  auth: Auth,
  db: Database,
  desktop?: TokenVerifier,
  app?: TokenVerifier,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const authorization = c.req.header("authorization");
    if (app && authorization && appBearer.test(authorization)) {
      const { path } = c.req;
      // The app works online; offline replicas and their sync protocol are Nileo Desktop's.
      if (path === "/sync" || path.startsWith("/sync/"))
        throw new DomainError("forbidden", "This route is outside app access");
      try {
        const identity = await app.verify(authorization);
        if (
          identity.clientId !== APP_CLIENT_ID ||
          !identity.scopes.includes(APP_SIGN_IN_SCOPE) ||
          identity.principal.role === "client"
        )
          throw new DomainError("forbidden", "A centre account is required");
        c.set("principal", identity.principal);
        c.set("appRequest", true);
      } catch (error) {
        if (!(error instanceof BearerError)) throw error;
        throw new DomainError("unauthorized", "Invalid app authorization");
      }
      await next();
      return;
    }
    if (desktop && authorization) {
      const { path, method } = c.req;
      const inventoryAllowed =
        path === "/admin/inventory/returns"
          ? method === "POST"
          : path.endsWith("/package-content")
            ? method === "PATCH"
            : method === "GET" ||
              (method === "POST" &&
                path.startsWith("/admin/inventory/products/") &&
                path.endsWith("/movements")) ||
              (method === "POST" && path === "/admin/inventory/products/bulk") ||
              (method === "POST" && path === "/admin/inventory/internal-use");
      const dateShiftAllowed = path.endsWith("/preview")
        ? method === "POST"
        : method === "GET" || method === "POST";
      const intakeAllowed =
        path === "/admin/intake-forms"
          ? method === "GET" || method === "POST"
          : path.endsWith("/publish") || path.endsWith("/archive")
            ? method === "POST"
            : method === "GET" || method === "PUT";
      const portfolioAllowed =
        path === "/admin/portfolio"
          ? method === "GET" || method === "POST"
          : path.endsWith("/image")
            ? method === "GET"
            : /\/(?:publish|unpublish|remove)$/.test(path)
              ? method === "POST"
              : method === "PUT";
      const clientDetailAllowed =
        method === "GET" ||
        (path.endsWith("/intake") && method === "POST") ||
        (path.endsWith("/controls") && method === "PATCH") ||
        (path.endsWith("/booking-invitation") && method === "POST") ||
        ((path === "/admin/clients/import" ||
          path === "/admin/clients/import/preview" ||
          path.endsWith("/photos")) &&
          method === "POST") ||
        (/^\/admin\/clients\/[\da-f-]+\/photos\/[\da-f-]+$/.test(path) &&
          (method === "PATCH" || method === "DELETE"));
      const accountingAllowed =
        path.endsWith("/policy/reviewed") || path === "/admin/accounting/commission-defaults"
          ? method === "GET" || method === "PUT"
          : path.endsWith("/payouts/reviewed")
            ? method === "POST"
            : method === "GET" ||
              (method === "PUT" &&
                /^\/admin\/accounting\/appointment-profitability\/[\da-f-]+\/costs$/.test(path));
      const campaignMutation =
        (method === "POST" &&
          /^\/admin\/marketing\/campaigns(?:\/[\da-f-]+\/(?:queue|cancel|test-(?:email|sms)))?$/.test(
            path,
          )) ||
        (method === "PATCH" && /^\/admin\/marketing\/campaigns\/[\da-f-]+$/.test(path));
      const giftCardMethod = /\/(?:code|check|reissue)$/.test(path)
        ? method === "POST"
        : path.endsWith("/expiry")
          ? method === "PATCH"
          : method === "GET" ||
            (path === "/admin/gift-cards" && method === "POST") ||
            (method === "PUT" && /^\/admin\/gift-cards\/offers\/[\da-f-]+$/.test(path));
      const rewardsAllowed =
        path === "/admin/rewards/stamps/program" || path === "/admin/rewards/policy/reviewed"
          ? method === "GET" || method === "PUT"
          : /^\/admin\/rewards\/stamps\/cards(?:\/[\da-f-]+)?$/.test(path) ||
              path === "/admin/rewards/stamps/notices/read" ||
              path === "/admin/rewards/stamps/bulk" ||
              path.endsWith("/adjustments")
            ? method === "POST"
            : path === "/admin/rewards/promotions"
              ? method === "GET" || method === "POST"
              : path.startsWith("/admin/rewards/promotions/")
                ? method === "PUT"
                : method === "GET";
      if (
        ((path === "/admin/portfolio" || path.startsWith("/admin/portfolio/")) &&
          !portfolioAllowed) ||
        (path.startsWith("/admin/clients/") && !clientDetailAllowed) ||
        (path.startsWith("/admin/accounting/") && !accountingAllowed) ||
        (path.startsWith("/admin/intake-forms") && !intakeAllowed) ||
        (path === "/admin/intake-forms" && method === "GET" && c.req.query("view") !== "summary") ||
        !DESKTOP_PROXY_ROUTE.test(path) ||
        (path.startsWith("/admin/rewards/") && !rewardsAllowed) ||
        (/^\/admin\/commerce\/checkouts\/[\da-f-]+\/reward(?:\/|$)/.test(path) &&
          method !== "POST") ||
        (path.startsWith("/admin/marketing/") &&
          (method === "GET"
            ? /\/(?:queue|cancel|test-(?:email|sms))$/.test(path)
            : !campaignMutation)) ||
        ((path === "/admin/gift-cards" || path.startsWith("/admin/gift-cards/")) &&
          !giftCardMethod) ||
        (method !== "POST" &&
          [
            "/appointments/desktop-booking",
            "/appointments/desktop-series",
            "/appointments/desktop-series/preview",
            "/appointments/desktop-visits",
            "/appointments/desktop-visits/preview",
          ].includes(path)) ||
        (path === "/admin/staff-accounts" && method !== "POST") ||
        (path === "/appointments/group" && method !== "POST") ||
        (/^\/admin\/staff\/[\da-f-]+$/.test(path) && method !== "PATCH") ||
        (path === "/admin/accounts/lookup" && method !== "POST") ||
        (path === "/admin/accounts/role/reviewed" && method !== "PUT") ||
        (path.endsWith("/account-role/reviewed") && method !== "PUT") ||
        (path.startsWith("/admin/services/") &&
          method !==
            (path === "/admin/services/reviewed" || path.endsWith("/resources/reviewed")
              ? "GET"
              : "PUT")) ||
        (path === "/admin/whatsapp/rules/reviewed" && method !== "PATCH") ||
        (path === "/admin/whatsapp/disconnect/reviewed" && method !== "POST") ||
        (path === "/admin/peak-prices" && method !== "GET" && method !== "PUT") ||
        (path === "/admin/email-delivery" && method !== "GET" && method !== "PUT") ||
        (path === "/admin/email-delivery/test-reviewed" && method !== "POST") ||
        (path === "/admin/settings/desktop" && method !== "GET" && method !== "PUT") ||
        (path === "/admin/settings/booking-policy/reviewed" &&
          method !== "GET" &&
          method !== "PUT") ||
        ([
          "/me",
          "/me/desktop-workspaces",
          "/appointments/calendar",
          "/appointments/peak-price",
          "/appointments/combination-availability",
          "/admin/reports/staff-work",
          "/admin/whatsapp/desk",
          "/admin/whatsapp/templates",
          "/admin/commerce/unpaid",
          "/admin/commerce/capabilities",
          "/admin/commerce/catalog-price",
          "/admin/passes",
          "/admin/passes/eligible",
          "/admin/chain/overview",
          "/admin/chain/settlement",
          "/admin/chain/centres",
          "/admin/time-clock",
          "/admin/time-clock/entries",
          "/admin/time-clock/entries/export",
          "/admin/messages",
          "/admin/reports/client-ranking",
          "/admin/reports/client-ranking/export",
        ].includes(path) &&
          method !== "GET") ||
        // Corrections of the working-time record stay on the web, with their audited reason.
        (path.startsWith("/admin/time-clock/clock-") && method !== "POST") ||
        (/^\/admin\/messages\/[\da-f-]+$/.test(path) && method !== "GET" && method !== "POST") ||
        (/^\/admin\/messages\/[\da-f-]+\/read$/.test(path) && method !== "POST") ||
        (path.startsWith("/admin/commerce/visits/") && method !== "POST") ||
        (path.endsWith("/imported-unpaid") && method !== "PUT") ||
        (path.startsWith("/admin/inventory/") && !inventoryAllowed) ||
        (path === "/admin/passes/refund-quote" && method !== "POST") ||
        (path === "/admin/benefit-plans" && method !== "GET" && method !== "POST") ||
        (path.startsWith("/admin/benefit-plans/") && method !== "PATCH") ||
        (path === "/admin/reviews/requests/automatic" && method !== "GET" && method !== "PUT") ||
        (path.startsWith("/admin/commerce/checkouts/") &&
          path.endsWith("/prices") &&
          method !== "PUT") ||
        ((path.startsWith("/admin/commerce/payments/") ||
          path.startsWith("/admin/commerce/refunds/") ||
          (path.startsWith("/admin/commerce/checkouts/") && path.endsWith("/void"))) &&
          method !== "POST") ||
        (path.startsWith("/admin/staff/") && path.includes("/date-shifts") && !dateShiftAllowed) ||
        (path.startsWith("/admin/staff/") &&
          (path.endsWith("/working-hours") ||
            path.endsWith("/capacity") ||
            path.endsWith("/access/reviewed")) &&
          method !== "GET" &&
          method !== "PUT")
      )
        throw new DomainError("forbidden", "This route is outside desktop access");
      try {
        const identity = await desktop.verify(authorization);
        if (
          identity.clientId !== DESKTOP_CLIENT_ID ||
          !identity.scopes.includes(DESKTOP_SIGN_IN_SCOPE) ||
          identity.principal.role === "client"
        )
          throw new DomainError("forbidden", "A centre account is required");
        c.set("principal", await actingPrincipal(db, c, identity.principal));
        c.set("desktopRequest", true);
        c.set("desktopDevice", identity.device);
      } catch (error) {
        if (!(error instanceof BearerError)) throw error;
        throw new DomainError("unauthorized", "Invalid desktop authorization");
      }
      await next();
      return;
    }
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    const principal = session ? await loadPrincipal(db, session.user.id) : null;
    if (!principal) throw new DomainError("unauthorized", "Authentication required");
    c.set("browserSessionId", session?.session.id);
    c.set("principal", await actingPrincipal(db, c, principal));
    await next();
  };
}
