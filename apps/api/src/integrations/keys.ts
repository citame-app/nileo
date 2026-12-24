import { createHash } from "node:crypto";
import {
  type ApiKey,
  type ApiKeyInput,
  INTEGRATION_KEY_PREFIX,
  type IntegrationScope,
} from "@sob/contracts";
import { type Database, integrationApiKey, user } from "@sob/db";
import { and, desc, eq, isNull } from "drizzle-orm";
import { recordAudit } from "../audit";
import { DomainError } from "../errors";

export interface IntegrationKey {
  cloud?: boolean;
  id: string;
  name: string;
  scopes: IntegrationScope[];
  /** The owner who created it: bookings are attributed to this account. */
  createdBy: string;
}

const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

const toApiKey = (row: typeof integrationApiKey.$inferSelect): ApiKey => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  scopes: row.scopes as IntegrationScope[],
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt?.toISOString() ?? null,
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  revokedAt: row.revokedAt?.toISOString() ?? null,
});

export async function listApiKeys(db: Database): Promise<ApiKey[]> {
  const rows = await db.select().from(integrationApiKey).orderBy(desc(integrationApiKey.createdAt));
  return rows.map(toApiKey);
}

export async function createApiKey(
  db: Database,
  userId: string,
  input: ApiKeyInput,
  claimId?: string,
) {
  // 256 random bits: a plain hash is enough to store it, there is nothing to brute-force.
  const secret = `${INTEGRATION_KEY_PREFIX}${Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url")}`;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(integrationApiKey)
      .values({
        id: claimId,
        cloud: !!claimId,
        name: input.name,
        prefix: secret.slice(0, 12),
        keyHash: hashOf(secret),
        scopes: [...new Set(input.scopes)],
        createdBy: userId,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      })
      .onConflictDoNothing({ target: integrationApiKey.id })
      .returning();
    if (!row) throw new DomainError("version_conflict", "This link has already been used");
    await recordAudit(tx, {
      actorUserId: userId,
      action: "integration.key_create",
      entity: "integration_api_key",
      entityId: row.id,
      metadata: { name: row.name, scopes: row.scopes },
    });
    return { ...toApiKey(row), secret };
  });
}

export async function revokeApiKey(db: Database, userId: string, id: string, now: Date) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(integrationApiKey)
      .set({ revokedAt: now })
      .where(and(eq(integrationApiKey.id, id), isNull(integrationApiKey.revokedAt)))
      .returning({ id: integrationApiKey.id });
    if (!row) throw new DomainError("not_found", "API key not found");
    await recordAudit(tx, {
      actorUserId: userId,
      action: "integration.key_revoke",
      entity: "integration_api_key",
      entityId: id,
    });
  });
}

/** The bearer token of a request, when it is shaped like one of our keys. */
export function apiKeyFrom(authorization: string | undefined): string | null {
  const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
  return token?.startsWith(INTEGRATION_KEY_PREFIX) ? token : null;
}

/** Resolves a live key, or null. A key dies with its creator's owner role. */
export async function verifyApiKey(
  db: Database,
  secret: string,
  now: Date,
): Promise<IntegrationKey | null> {
  const [found] = await db
    .select({ key: integrationApiKey, role: user.role })
    .from(integrationApiKey)
    .innerJoin(user, eq(user.id, integrationApiKey.createdBy))
    .where(eq(integrationApiKey.keyHash, hashOf(secret)));
  if (found?.role !== "owner") return null;
  const { key } = found;
  if (key.revokedAt || (key.expiresAt && key.expiresAt <= now)) return null;
  if (!key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() > 60_000)
    await db
      .update(integrationApiKey)
      .set({ lastUsedAt: now })
      .where(eq(integrationApiKey.id, key.id));
  return {
    id: key.id,
    cloud: key.cloud,
    name: key.name,
    scopes: key.scopes as IntegrationScope[],
    createdBy: key.createdBy,
  };
}
