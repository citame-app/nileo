import { createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import {
  APP_CLIENT_ID,
  DESKTOP_CLIENT_ID,
  DESKTOP_DEVICE_TOKEN_PREFIX,
  DESKTOP_SIGN_IN_SCOPE,
  desktopCalendarTargetSchema,
  desktopDeviceLinkResponseSchema,
  desktopReceiptDestinationSchema,
  desktopWorkspaceSchema,
  deviceLinkRequestSchema,
  deviceProofSchema,
  type LinkedDeviceKind,
  type OAuthScope,
  permissionsFor,
} from "@sob/contracts";
import { type Database, desktopDevice, oauthClient, oauthConsent, session } from "@sob/db";
import { type StateBackend, temporaryState } from "../auth/secondary-storage";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { recordAudit } from "../audit";
import { requireRole } from "../auth/policy";
import { type AppEnv, loadPrincipal, type Principal } from "../auth/principal";
import type { AppConfig } from "../config";
import { DomainError } from "../errors";
import { parseOrThrow, readJson } from "../http";
import { BearerError, type TokenVerifier } from "../mcp/verify";
import { receiptHasHostedOrder, saleRow } from "../modules/commerce/service";
import { desktopResource } from "./desktop";
import { desktopWorkspacePath } from "./desktop-workspaces";

export const isDesktopDeviceBearer = (header: string | undefined) =>
  /^Bearer\s+cd1\./i.test(header ?? "");
const deviceId = z.uuid();
const base64url = /^[A-Za-z0-9_-]+$/;
const enrollment = deviceLinkRequestSchema;
const proof = deviceProofSchema;
const loopbackOrigin = z
  .string()
  .regex(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/)
  .refine((origin) => {
    try {
      return new URL(origin).origin === origin;
    } catch {
      return false;
    }
  });
const calendarDestination = { calendar: desktopCalendarTargetSchema };
const workspaceDestination = { workspace: desktopWorkspaceSchema };
const receiptDestination = desktopReceiptDestinationSchema.shape;
const browserOrigin = { origin: loopbackOrigin, proof: proof.optional() };
const browserRequest = z.union([
  z.strictObject({ ...browserOrigin, ...calendarDestination }),
  z.strictObject({ ...browserOrigin, ...workspaceDestination }),
  z.strictObject({ ...browserOrigin, ...receiptDestination }),
]);
const browserSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("device"), id: deviceId }),
  z.object({ kind: z.literal("session"), id: z.string() }),
]);
const savedBrowserTicket = z.union([
  z.strictObject({ source: browserSource, ...calendarDestination }),
  z.strictObject({ source: browserSource, ...workspaceDestination }),
  z.strictObject({ source: browserSource, ...receiptDestination }),
]);

async function browserPath(
  db: Database,
  saved: z.infer<typeof savedBrowserTicket>,
  principal: Principal,
) {
  if ("workspace" in saved) return desktopWorkspacePath(saved.workspace, principal);
  if ("receipt" in saved) {
    const sales = desktopWorkspacePath("sales", principal);
    if (!sales) return null;
    try {
      await saleRow(db, saved.receipt, principal);
    } catch (error) {
      if (error instanceof DomainError && error.code === "not_found") return null;
      throw error;
    }
    const query = new URLSearchParams({ checkout: saved.receipt });
    if (saved.bankPayment) {
      if (!(await receiptHasHostedOrder(db, saved.receipt, saved.bankPayment))) return null;
      query.set("bankPayment", saved.bankPayment);
    }
    return `${sales}?${query}`;
  }
  if (
    saved.calendar.view === "resources" &&
    !permissionsFor(principal.role, principal.accessPreset).allCalendars
  )
    return null;
  const query = new URLSearchParams({ date: saved.calendar.date, view: saved.calendar.view });
  if (saved.calendar.staff) query.set("staff", saved.calendar.staff);
  return `/admin/calendar?${query}`;
}
const handoffTicket = z.string().length(43).regex(base64url);
const proofWindowSeconds = 120;
const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
const invalidBearer = () => new BearerError("invalid_token", "Invalid device authorization");
type Device = typeof desktopDevice.$inferSelect;

function publicKey(encoded: string) {
  const raw = Buffer.from(encoded, "base64url");
  if (raw.length !== 32 || raw.toString("base64url") !== encoded)
    throw new DomainError("validation_error", "Invalid device public key");
  return createPublicKey({ key: Buffer.concat([spkiPrefix, raw]), format: "der", type: "spki" });
}

const deviceKind = (clientId: string | undefined): LinkedDeviceKind =>
  clientId === APP_CLIENT_ID ? "app" : "desktop";

async function revoke(db: Database, id: string, userId: string) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(desktopDevice)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(desktopDevice.id, id),
          eq(desktopDevice.userId, userId),
          isNull(desktopDevice.revokedAt),
        ),
      )
      .returning({ id: desktopDevice.id, grantId: desktopDevice.grantId });
    if (!row) return;
    const [grant] = await tx
      .select({ clientId: oauthConsent.clientId })
      .from(oauthConsent)
      .where(eq(oauthConsent.id, row.grantId));
    await recordAudit(tx, {
      actorUserId: userId,
      action: `oauth.${deviceKind(grant?.clientId)}_device_revoked`,
      entity: "desktop_device",
      entityId: row.id,
    });
  });
}

/**
 * `/me/desktop-devices`: the account's linked Nileo Desktop and Nileo app devices. A device
 * belongs to the client whose consent (grant) enrolled it, so the kind needs no column.
 */
export function desktopDeviceAccountRoutes(db: Database) {
  return new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      requireRole(c.get("principal"), "owner", "staff");
      await next();
    })
    .get("/", async (c) => {
      const rows = await db
        .select({
          id: desktopDevice.id,
          clientId: oauthConsent.clientId,
          label: desktopDevice.label,
          linkedAt: desktopDevice.linkedAt,
          lastSeenAt: desktopDevice.lastSeenAt,
        })
        .from(desktopDevice)
        .innerJoin(oauthConsent, eq(oauthConsent.id, desktopDevice.grantId))
        .where(
          and(eq(desktopDevice.userId, c.get("principal").userId), isNull(desktopDevice.revokedAt)),
        )
        .orderBy(desc(desktopDevice.lastSeenAt), desc(desktopDevice.id));
      return c.json({
        devices: rows.map(({ clientId, ...device }) => ({ ...device, kind: deviceKind(clientId) })),
      });
    })
    .delete("/:deviceId", async (c) => {
      await revoke(db, parseOrThrow(deviceId, c.req.param("deviceId")), c.get("principal").userId);
      return c.body(null, 204);
    });
}

/** A first-party native OAuth client whose devices hold an Ed25519 key (ADR 0008, ADR 0033). */
export interface NativeDeviceClient {
  kind: LinkedDeviceKind;
  clientId: string;
  scope: OAuthScope;
  /** Audience of the enrollment OAuth token and of the device access tokens. */
  resource: string;
  /** Prefix that marks the device access token in an `Authorization` header. */
  tokenPrefix: string;
  /** First line of every signed proof, so a proof for one client never verifies for another. */
  proofContext: string;
  /** Label of the HMAC key derived from the auth secret that signs the device access tokens. */
  secretLabel: string;
  expiresIn: number;
  /** Desktop only: OAuth tokens with `offline_access` from older builds still authenticate. */
  legacyOAuth: boolean;
  /** Pass a demoted (client role) principal through so `requireAuth` refuses it with a 403. */
  passClientPrincipals: boolean;
}

export const desktopDeviceClient = (config: AppConfig): NativeDeviceClient => ({
  kind: "desktop",
  clientId: DESKTOP_CLIENT_ID,
  scope: DESKTOP_SIGN_IN_SCOPE,
  resource: desktopResource(config.auth.baseURL),
  tokenPrefix: DESKTOP_DEVICE_TOKEN_PREFIX,
  proofContext: "citame-desktop-v1",
  secretLabel: "citame:desktop:access:v1",
  expiresIn: config.oauth.accessTokenTtlSeconds,
  legacyOAuth: true,
  passClientPrincipals: false,
});

const isStaff = (principal: Principal | null) =>
  principal?.role === "owner" || principal?.role === "staff";

/**
 * Device enrollment and renewal shared by the first-party native clients: `POST /link` (OAuth
 * access token for the client's audience + public key), `POST /token` and `POST /revoke` (signed
 * proof), and the bearer verifier for the short-lived device access tokens.
 */
export function createDeviceAuthority({
  db,
  valkey,
  config,
  oauth,
  client,
}: {
  db: Database;
  valkey: StateBackend;
  config: AppConfig;
  oauth: TokenVerifier;
  client: NativeDeviceClient;
}) {
  const { resource, kind, expiresIn } = client;
  const state = temporaryState(valkey, config.valkeyKeyPrefix);
  const secret = createHmac("sha256", config.auth.secret).update(client.secretLabel).digest();
  const bearerToken = new RegExp(
    `^Bearer\\s+${client.tokenPrefix.replace(".", "\\.")}(\\S+)$`,
    "i",
  );
  const invalidAuthorization = `Invalid ${kind} authorization`;

  async function activePrincipal(device: Device, options: { clients?: boolean } = {}) {
    const [registered] = await db
      .select({ disabled: oauthClient.disabled })
      .from(oauthClient)
      .where(eq(oauthClient.clientId, client.clientId));
    if (!registered || registered.disabled || device.revokedAt) return null;
    const principal = await loadPrincipal(db, device.userId);
    if (options.clients && principal?.role === "client") return principal;
    return isStaff(principal) ? principal : null;
  }

  /** A device enrolled through this client's consent; another client's device is not found. */
  async function findDevice(id: string) {
    const [row] = await db
      .select({ device: desktopDevice })
      .from(desktopDevice)
      .innerJoin(oauthConsent, eq(oauthConsent.id, desktopDevice.grantId))
      .where(and(eq(desktopDevice.id, id), eq(oauthConsent.clientId, client.clientId)));
    return row?.device;
  }

  async function verifyProof(
    action: "token" | "revoke" | "browser-ticket",
    input: z.infer<typeof proof>,
    binding: string[] = [],
  ) {
    const device = await findDevice(input.deviceId);
    if (!device || device.revokedAt) throw new DomainError("not_found", "Device disconnected");
    const now = Math.floor(Date.now() / 1000);
    const message = [
      client.proofContext,
      resource,
      device.id,
      action,
      input.issuedAt,
      input.nonce,
      ...binding,
    ].join("\n");
    if (
      Math.abs(now - input.issuedAt) > proofWindowSeconds ||
      !verify(
        null,
        Buffer.from(message),
        publicKey(device.publicKey),
        Buffer.from(input.signature, "base64url"),
      )
    )
      throw new DomainError("unauthorized", "Invalid device proof");
    // Consume a signed nonce once across API replicas, for the entire proof validity window.
    const claimed = await state.claim(
      `:${kind}-proof:${device.id}:${input.nonce}`,
      proofWindowSeconds * 2 + 1,
    );
    if (!claimed) throw new DomainError("unauthorized", "Invalid device proof");
    return device;
  }

  const verifier: TokenVerifier = {
    async verify(header) {
      const token = bearerToken.exec(header ?? "")?.[1];
      if (!token) {
        if (!client.legacyOAuth) throw invalidBearer();
        const legacy = await oauth.verify(header);
        // OAuth tokens from the current native client are for enrollment only.
        if (!legacy.scopes.includes("offline_access")) throw invalidBearer();
        return legacy;
      }
      const payload = await jwtVerify(token, secret, {
        issuer: resource,
        audience: resource,
        algorithms: ["HS256"],
        typ: "citame-device+jwt",
        requiredClaims: ["exp", "iat", "sub", "device"],
      }).then(
        ({ payload }) => payload,
        () => {
          throw invalidBearer();
        },
      );
      const id = deviceId.safeParse(payload.device);
      if (!id.success || payload.exp === undefined) throw invalidBearer();
      const device = await findDevice(id.data);
      if (!device || device.userId !== payload.sub) throw invalidBearer();
      const principal = await activePrincipal(device, { clients: client.passClientPrincipals });
      if (!principal) throw invalidBearer();
      return {
        clientId: client.clientId,
        scopes: [client.scope],
        principal,
        device: { deviceId: device.id, userId: device.userId, expiresAt: payload.exp * 1000 },
      };
    },
  };

  const routes = new Hono()
    .use("*", async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      await next();
    })
    .post("/link", async (c) => {
      const input = parseOrThrow(enrollment, await readJson(c));
      publicKey(input.publicKey);
      const identity = await oauth.verify(c.req.header("authorization")).catch((error: unknown) => {
        if (!(error instanceof BearerError)) throw error;
        throw new DomainError("unauthorized", invalidAuthorization);
      });
      if (
        identity.clientId !== client.clientId ||
        !identity.scopes.includes(client.scope) ||
        !identity.grantId ||
        !identity.tokenId
      )
        throw new DomainError(
          "forbidden",
          kind === "app"
            ? "An app authorization is required"
            : "A desktop authorization is required",
        );
      requireRole(identity.principal, "owner", "staff");
      const { grantId, tokenId: enrollmentId } = identity;
      const userId = identity.principal.userId;
      const device = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(desktopDevice)
          .values({ ...input, enrollmentId, userId, grantId })
          .onConflictDoNothing({ target: desktopDevice.enrollmentId })
          .returning();
        if (created) {
          await recordAudit(tx, {
            actorUserId: userId,
            action: `oauth.${kind}_device_linked`,
            entity: "desktop_device",
            entityId: created.id,
          });
          return created;
        }
        const [existing] = await tx
          .select()
          .from(desktopDevice)
          .where(eq(desktopDevice.enrollmentId, enrollmentId));
        return existing;
      });
      if (
        !device ||
        device.userId !== userId ||
        device.publicKey !== input.publicKey ||
        device.revokedAt
      )
        throw new DomainError("forbidden", "This authorization has already been used");
      // Enrollment returns an identifier only. Issuing a bearer also requires proof of key ownership.
      return c.json(desktopDeviceLinkResponseSchema.parse({ deviceId: device.id }));
    })
    .post("/token", async (c) => {
      const device = await verifyProof("token", parseOrThrow(proof, await readJson(c)));
      if (!(await activePrincipal(device)))
        throw new DomainError("forbidden", "Device access denied");
      const [updated] = await db
        .update(desktopDevice)
        .set({ lastSeenAt: new Date() })
        .where(and(eq(desktopDevice.id, device.id), isNull(desktopDevice.revokedAt)))
        .returning({ id: desktopDevice.id });
      if (!updated) throw new DomainError("not_found", "Device disconnected");
      const access = await new SignJWT({ device: device.id })
        .setProtectedHeader({ alg: "HS256", typ: "citame-device+jwt" })
        .setSubject(device.userId)
        .setIssuer(resource)
        .setAudience(resource)
        .setIssuedAt()
        .setExpirationTime(`${expiresIn}s`)
        .sign(secret);
      return c.json({
        access_token: client.tokenPrefix + access,
        expires_in: expiresIn,
        token_type: "Bearer",
      });
    })
    .post("/revoke", async (c) => {
      const device = await verifyProof("revoke", parseOrThrow(proof, await readJson(c)));
      await revoke(db, device.id, device.userId);
      return c.body(null, 204);
    });

  return { routes, verifier, findDevice, activePrincipal, verifyProof };
}

export function createDesktopDevices({
  db,
  valkey,
  config,
  oauth,
  currentBrowserSession,
  browserSession,
}: {
  db: Database;
  valkey: StateBackend;
  config: AppConfig;
  oauth: TokenVerifier;
  currentBrowserSession: (headers: Headers) => Promise<string | undefined>;
  browserSession: (userId: string) => Promise<Response>;
}) {
  const authority = createDeviceAuthority({
    db,
    valkey,
    config,
    oauth,
    client: desktopDeviceClient(config),
  });
  const { findDevice, activePrincipal, verifyProof, verifier } = authority;

  async function browserPrincipal(source: z.infer<typeof browserSource>) {
    if (source.kind === "device") {
      const device = await findDevice(source.id);
      return device ? activePrincipal(device) : null;
    }
    const [current] = await db
      .select({ userId: session.userId })
      .from(session)
      .where(and(eq(session.id, source.id), gt(session.expiresAt, new Date())));
    const principal = current ? await loadPrincipal(db, current.userId) : null;
    return isStaff(principal) ? principal : null;
  }

  const tickets = temporaryState(valkey, config.valkeyKeyPrefix);
  const browserTicketKey = (origin: string, ticket: string) =>
    `:desktop-browser:${createHash("sha256").update(origin).update(":").update(ticket).digest("hex")}`;

  const routes = new Hono()
    .use("*", async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      await next();
    })
    .post("/browser-ticket", async (c) => {
      const input = parseOrThrow(browserRequest, await readJson(c));
      const { origin } = input;
      let source: z.infer<typeof browserSource>;
      if (input.proof) {
        const binding =
          "workspace" in input
            ? [origin, "workspace", input.workspace]
            : "receipt" in input
              ? [
                  origin,
                  "receipt",
                  input.receipt,
                  ...(input.bankPayment ? ["bank-payment", input.bankPayment] : []),
                ]
              : [origin, input.calendar.date, input.calendar.view, input.calendar.staff ?? ""];
        const device = await verifyProof("browser-ticket", input.proof, binding);
        source = { kind: "device", id: device.id };
      } else {
        if (c.req.header("origin") !== new URL(config.auth.baseURL).origin)
          throw new DomainError("forbidden", "Invalid browser handoff");
        const sessionId = await currentBrowserSession(c.req.raw.headers);
        if (!sessionId) throw new DomainError("unauthorized", "Browser handoff requires a session");
        source = { kind: "session", id: sessionId };
      }
      const { origin: _origin, proof: _proof, ...destination } = input;
      const saved = { source, ...destination };
      const principal = await browserPrincipal(source);
      if (!principal || !(await browserPath(db, saved, principal)))
        throw new DomainError("forbidden", "Access denied");
      const ticket = randomBytes(32).toString("base64url");
      await tickets.set(browserTicketKey(input.origin, ticket), JSON.stringify(saved), 60);
      return c.json({ ticket });
    })
    .post("/browser", async (c) => {
      const origin = loopbackOrigin.safeParse(c.req.header("origin"));
      if (
        !origin.success ||
        c.req.header("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded"
      )
        throw new DomainError("forbidden", "Invalid browser handoff");
      c.header("Referrer-Policy", "no-referrer");
      const body = await c.req.formData().catch(() => null);
      const ticket = handoffTicket.safeParse(body?.get("ticket"));
      if (!ticket.success) throw new DomainError("unauthorized", "Invalid browser handoff");
      const serialized = await tickets.getAndDelete(browserTicketKey(origin.data, ticket.data));
      if (typeof serialized !== "string")
        throw new DomainError("unauthorized", "Expired browser handoff");
      const saved = savedBrowserTicket.parse(JSON.parse(serialized));
      const principal = await browserPrincipal(saved.source);
      const path = principal && (await browserPath(db, saved, principal));
      if (!path) throw new DomainError("forbidden", "Access denied");
      const response = await browserSession(principal.userId);
      if (!response.ok) return response;
      for (const cookie of response.headers.getSetCookie())
        c.header("Set-Cookie", cookie, { append: true });
      return c.redirect(path, 303);
    })
    .route("/", authority.routes);

  return { routes, verifier };
}
