import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import {
  type InstagramConnect,
  type InstagramConnection,
  type InstagramImport,
  type InstagramMedia,
  type InstagramMediaPage,
  permissionsFor,
} from "@sob/contracts";
import { type Database, instagramConnection } from "@sob/db";
import { eq } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { uploadPortfolio } from "./portfolio";

/**
 * Instagram API with Instagram Login: the owner pastes a long-lived token of the salon's
 * professional account. Nileo reads its posts and copies chosen images into the portfolio
 * as private drafts. Nothing is published to or from Instagram automatically.
 */
const GRAPH = "https://graph.instagram.com";
const VERSION = "v23.0";
/** Instagram serves images up to 1440 px; their JPEGs stay well under this. */
const IMPORT_MAX_BYTES = 8 * 1024 * 1024;
const DAY_MS = 86_400_000;
/** Image hosts of Instagram's CDN; anything else is refused before downloading. */
const MEDIA_HOST = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export interface InstagramDeps {
  db: Database;
  secret: string;
  fetch?: Fetch;
  now: () => Date;
}

function key(secret: string) {
  return Buffer.from(hkdfSync("sha256", secret, "sob.instagram", "instagram-token-v1", 32));
}
export function sealToken(secret: string, token: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), nonce);
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [
    "v1",
    nonce.toString("base64url"),
    data.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
  ].join(".");
}
export function openToken(secret: string, sealed: string) {
  const [version, nonce, data, tag] = sealed.split(".");
  if (version !== "v1" || !nonce || !data || !tag) throw new Error("Unreadable Instagram token");
  const decipher = createDecipheriv("aes-256-gcm", key(secret), Buffer.from(nonce, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

const unavailable = (message = "Instagram did not answer; try again later") =>
  new DomainError("invalid_state", message);

async function graph<T>(deps: InstagramDeps, path: string, token: string, params = {}) {
  const url = new URL(`${GRAPH}/${path}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
  url.searchParams.set("access_token", token);
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(url.toString(), {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw unavailable();
  }
  if (response.status === 400 || response.status === 401 || response.status === 403)
    throw new DomainError(
      "invalid_state",
      "Instagram rejected the access token; link the account again",
    );
  if (!response.ok) throw unavailable();
  return (await response.json()) as T;
}

async function current(deps: InstagramDeps) {
  const [row] = await deps.db.select().from(instagramConnection);
  return row ?? null;
}

/** Long-lived tokens last 60 days and can be refreshed once they are a day old. */
async function liveToken(deps: InstagramDeps) {
  const row = await current(deps);
  if (!row) throw new DomainError("invalid_state", "Link the salon's Instagram account first");
  const token = openToken(deps.secret, row.sealedToken);
  const now = deps.now();
  const stale =
    now.getTime() - row.refreshedAt.getTime() > DAY_MS &&
    (!row.expiresAt || row.expiresAt.getTime() - now.getTime() < 20 * DAY_MS);
  if (!stale) return token;
  try {
    const fresh = await graph<{ access_token?: string; expires_in?: number }>(
      deps,
      "refresh_access_token",
      token,
      { grant_type: "ig_refresh_token" },
    );
    if (!fresh.access_token) return token;
    await deps.db
      .update(instagramConnection)
      .set({
        sealedToken: sealToken(deps.secret, fresh.access_token),
        refreshedAt: now,
        expiresAt: fresh.expires_in ? new Date(now.getTime() + fresh.expires_in * 1000) : null,
        updatedAt: now,
      })
      .where(eq(instagramConnection.id, 1));
    return fresh.access_token;
  } catch {
    // Refreshing is best effort; the current token still works until it expires.
    return token;
  }
}

export async function instagramStatus(
  deps: InstagramDeps,
  p: Principal,
): Promise<InstagramConnection> {
  requirePermission(p, "editCatalog");
  const row = await current(deps);
  return {
    connected: Boolean(row),
    username: row?.username ?? null,
    expiresAt: row?.expiresAt?.toISOString() ?? null,
    canManage: permissionsFor(p.role, p.accessPreset).manageSettings,
  };
}

export async function connectInstagram(deps: InstagramDeps, p: Principal, input: InstagramConnect) {
  requirePermission(p, "manageSettings");
  const account = await graph<{ user_id?: string | number; id?: string; username?: string }>(
    deps,
    `${VERSION}/me`,
    input.accessToken,
    { fields: "user_id,username" },
  );
  const accountId = String(account.user_id ?? account.id ?? "");
  const username = account.username ?? "";
  if (!/^\d{1,40}$/.test(accountId) || !/^[A-Za-z0-9._]{1,64}$/.test(username))
    throw unavailable("Instagram did not return a professional account for this token");
  const now = deps.now();
  const values = {
    sealedToken: sealToken(deps.secret, input.accessToken),
    accountId,
    username,
    // Long-lived tokens last 60 days; the refresh answer replaces this estimate.
    expiresAt: new Date(now.getTime() + 60 * DAY_MS),
    refreshedAt: now,
    connectedBy: p.userId,
    updatedAt: now,
  };
  await deps.db.transaction(async (tx) => {
    await tx
      .insert(instagramConnection)
      .values({ id: 1, ...values })
      .onConflictDoUpdate({ target: instagramConnection.id, set: values });
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "instagram.connected",
      entity: "instagram_connection",
      entityId: accountId,
      metadata: { username },
    });
  });
  return instagramStatus(deps, p);
}

export async function disconnectInstagram(deps: InstagramDeps, p: Principal) {
  requirePermission(p, "manageSettings");
  await deps.db.transaction(async (tx) => {
    const removed = await tx.delete(instagramConnection).returning();
    if (removed.length)
      await recordAudit(tx, {
        actorUserId: p.userId,
        action: "instagram.disconnected",
        entity: "instagram_connection",
        entityId: removed[0]?.accountId ?? null,
      });
  });
  return instagramStatus(deps, p);
}

function cdnUrl(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && MEDIA_HOST.test(url.hostname) ? url.toString() : null;
  } catch {
    return null;
  }
}

type RawMedia = {
  id: string;
  caption?: string;
  media_type?: string;
  media_url?: string;
  permalink?: string;
  timestamp?: string;
  children?: { data?: { media_type?: string; media_url?: string }[] };
};
const kinds: Record<string, InstagramMedia["kind"]> = {
  IMAGE: "image",
  CAROUSEL_ALBUM: "album",
};

export async function instagramMedia(
  deps: InstagramDeps,
  p: Principal,
  after?: string,
): Promise<InstagramMediaPage> {
  requirePermission(p, "editCatalog");
  const token = await liveToken(deps);
  const page = await graph<{ data?: RawMedia[]; paging?: { cursors?: { after?: string } } }>(
    deps,
    `${VERSION}/me/media`,
    token,
    {
      fields: "id,caption,media_type,media_url,permalink,timestamp",
      limit: 24,
      ...(after ? { after } : {}),
    },
  );
  const rows = page.data ?? [];
  const media = rows.flatMap((row): InstagramMedia[] => {
    const kind = kinds[row.media_type ?? ""];
    if (!kind || !/^\d{1,40}$/.test(row.id)) return [];
    const postedAt = row.timestamp ? new Date(row.timestamp) : null;
    return [
      {
        id: row.id,
        caption: row.caption ?? null,
        kind,
        imageUrl: cdnUrl(row.media_url),
        permalink: row.permalink?.startsWith("https://www.instagram.com/") ? row.permalink : null,
        postedAt: postedAt && !Number.isNaN(postedAt.getTime()) ? postedAt.toISOString() : null,
      },
    ];
  });
  const next = page.paging?.cursors?.after;
  return {
    media,
    next: rows.length >= 24 && next && /^[A-Za-z0-9_=-]{1,512}$/.test(next) ? next : null,
  };
}

/** The image of a post (first image of an album), downloaded only from Instagram's CDN. */
async function download(deps: InstagramDeps, token: string, mediaId: string) {
  const media = await graph<RawMedia>(deps, `${VERSION}/${mediaId}`, token, {
    fields: "id,media_type,media_url,children{media_type,media_url}",
  });
  const source =
    media.media_type === "IMAGE"
      ? media.media_url
      : media.media_type === "CAROUSEL_ALBUM"
        ? media.children?.data?.find((child) => child.media_type === "IMAGE")?.media_url
        : undefined;
  if (!source) throw new DomainError("validation_error", "Only Instagram photos can be imported");
  const url = cdnUrl(source);
  if (!url) throw unavailable();
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(url, {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw unavailable();
  }
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (!response.ok || declared > IMPORT_MAX_BYTES) throw unavailable();
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > IMPORT_MAX_BYTES)
    throw new DomainError("validation_error", "The Instagram image is too large to import");
  return Buffer.from(bytes).toString("base64");
}

export async function importInstagram(deps: InstagramDeps, p: Principal, input: InstagramImport) {
  requirePermission(p, "editCatalog");
  const token = await liveToken(deps);
  const imageBase64 = await download(deps, token, input.mediaId);
  return uploadPortfolio(
    deps.db,
    {
      idempotencyKey: input.idempotencyKey,
      caption: input.caption,
      alt: input.alt,
      serviceId: input.serviceId,
      imageBase64,
    },
    p,
    deps.now(),
    { maxInputBytes: IMPORT_MAX_BYTES, source: "instagram" },
  );
}
