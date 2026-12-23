import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  BOOKING_INVITATION_MAX_CONTACTS,
  type Campaign,
  type CampaignCreate,
  type CampaignDetailQuery,
  type CampaignEmailLayout,
  type CampaignQuery,
  type CampaignQueue,
  type CampaignUpdate,
  campaignEmailHasBookingLink,
  campaignEmailLayoutSchema,
  campaignEmailLayoutText,
  campaignSchema,
} from "@sob/contracts";
import {
  auditLog,
  clientProfile,
  type Database,
  marketingCampaign,
  marketingDelivery,
} from "@sob/db";
import { and, count, desc, eq, getTableColumns, ilike, inArray, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import type { NotificationConfig } from "../../config";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { normalizeClientPhoto } from "../clients/photo-image";
import { getSalonSettings } from "../settings/service";
import { alignToSendWindow, campaignAudience, marketingCapabilities } from "./audience";

type Connection = Database | Tx;
export type CampaignRow = typeof marketingCampaign.$inferSelect;
const editablePurpose = () =>
  inArray(marketingCampaign.purpose, ["campaign", "booking_invitation"]);

function normalizeEmail(fields: Omit<CampaignCreate, "id">) {
  if (!fields.emailLayout) return fields;
  if (fields.channel === "sms")
    throw new DomainError("validation_error", "Formatted content requires an email channel");
  return { ...fields, emailBody: campaignEmailLayoutText(fields.emailLayout) };
}

async function normalizedHeader(
  layout: CampaignEmailLayout,
  existing?: CampaignEmailLayout["headerImage"],
): Promise<CampaignEmailLayout> {
  const { headerImage } = layout;
  if (!headerImage || existing?.imageBase64 === headerImage.imageBase64) return layout;
  const { image } = await normalizeClientPhoto(headerImage.imageBase64);
  return { ...layout, headerImage: { ...headerImage, imageBase64: image.toString("base64") } };
}

function draftPurpose(fields: Pick<CampaignCreate, "audience" | "trigger">) {
  if (!fields.audience.selectedClientIds) return "campaign";
  if (fields.trigger !== "manual")
    throw new DomainError("validation_error", "Booking invitations must be one-time campaigns");
  return "booking_invitation";
}
export const emptyCampaignCounts = () => ({
  pending: 0,
  processing: 0,
  sent: 0,
  skipped: 0,
  failed: 0,
  unknown: 0,
  cancelled: 0,
});
export async function campaignRow(db: Connection, id: string, lock = false) {
  const query = db
    .select()
    .from(marketingCampaign)
    .where(and(eq(marketingCampaign.id, id), editablePurpose()));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new DomainError("not_found", "Campaign not found");
  return row;
}
async function campaignCounts(db: Connection, ids: string[]) {
  const counts = ids.length
    ? await db
        .select({
          campaignId: marketingDelivery.campaignId,
          status: marketingDelivery.status,
          n: count(),
        })
        .from(marketingDelivery)
        .where(inArray(marketingDelivery.campaignId, ids))
        .groupBy(marketingDelivery.campaignId, marketingDelivery.status)
    : [];
  const totals = new Map(ids.map((id) => [id, emptyCampaignCounts()]));
  for (const row of counts) {
    const target = totals.get(row.campaignId);
    if (target) target[row.status] = row.n;
  }
  return totals;
}
export async function campaignViews(
  db: Connection,
  rows: (CampaignRow & { hasHeaderImage?: boolean })[],
  includeEmailLayout = false,
  includeHeaderImage = false,
): Promise<Campaign[]> {
  const totals = await campaignCounts(
    db,
    rows.map((row) => row.id),
  );
  const contactIds = [...new Set(rows.flatMap((row) => row.audience.selectedClientIds ?? []))];
  const contacts = contactIds.length
    ? await db
        .select({ id: clientProfile.id, name: clientProfile.name })
        .from(clientProfile)
        .where(
          and(
            inArray(clientProfile.id, contactIds),
            isNull(clientProfile.deletedAt),
            isNull(clientProfile.mergedIntoId),
          ),
        )
    : [];
  const contactNames = new Map(contacts.map(({ id, name }) => [id, name]));
  return rows.map((row) => {
    const {
      createdBy: _,
      requestDigest: __,
      evaluatedAt: ___,
      purpose: ____,
      emailLayout,
      hasHeaderImage,
      ...visible
    } = row;
    const layout = includeEmailLayout
      ? campaignEmailLayoutSchema.nullable().parse(emailLayout)
      : undefined;
    const { headerImage, ...textLayout } = layout ?? {};
    return campaignSchema.parse({
      ...visible,
      ...(includeEmailLayout && {
        emailLayout: layout && (includeHeaderImage ? layout : textLayout),
      }),
      ...(includeHeaderImage && hasHeaderImage ? { hasHeaderImage: true } : {}),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      scheduledFor: row.scheduledFor?.toISOString() ?? null,
      activatedAt: row.activatedAt?.toISOString() ?? null,
      counts: totals.get(row.id),
      selectedContacts: row.audience.selectedClientIds?.flatMap((id) => {
        const canonicalId = id.toLowerCase();
        const name = contactNames.get(canonicalId);
        return name === undefined ? [] : [{ id: canonicalId, name }];
      }),
    });
  });
}
export async function getCampaign(
  db: Database,
  id: string,
  p: Principal,
  query: CampaignDetailQuery,
) {
  requirePermission(p, "editCatalog");
  return db.transaction(
    async (tx) =>
      (
        await campaignViews(
          tx,
          [await campaignRow(tx, id)],
          query.emailLayout === "1",
          query.headerImages === "1",
        )
      )[0]!,
    {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    },
  );
}
export async function compareCampaigns(db: Database, ids: string[], p: Principal) {
  requirePermission(p, "editCatalog");
  return db.transaction(
    async (tx) => {
      const rows = await tx
        .select({
          id: marketingCampaign.id,
          name: marketingCampaign.name,
          channel: marketingCampaign.channel,
          status: marketingCampaign.status,
        })
        .from(marketingCampaign)
        .where(and(inArray(marketingCampaign.id, ids), editablePurpose()));
      if (rows.length !== ids.length) throw new DomainError("not_found", "Campaign not found");
      const byId = new Map(rows.map((row) => [row.id, row]));
      const counts = await campaignCounts(tx, ids);
      return {
        campaigns: ids.map((id) => {
          const row = byId.get(id);
          if (!row) throw new DomainError("not_found", "Campaign not found");
          return { ...row, counts: counts.get(id) ?? emptyCampaignCounts() };
        }),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function listCampaigns(db: Database, q: CampaignQuery, p: Principal) {
  requirePermission(p, "editCatalog");
  const term = q.search.replace(/[\\%_]/g, "\\$&");
  const where = and(
    q.bookingInvitations ? editablePurpose() : eq(marketingCampaign.purpose, "campaign"),
    q.search ? ilike(marketingCampaign.name, `%${term}%`) : undefined,
    q.status ? eq(marketingCampaign.status, q.status) : undefined,
  );
  return db.transaction(
    async (tx) => {
      const [total] = await tx.select({ n: count() }).from(marketingCampaign).where(where);
      const rows = await tx
        .select({
          ...getTableColumns(marketingCampaign),
          emailLayout: sql<
            CampaignRow["emailLayout"]
          >`${marketingCampaign.emailLayout} - 'headerImage'`,
          hasHeaderImage: sql<boolean>`coalesce(jsonb_typeof(${marketingCampaign.emailLayout}->'headerImage') = 'object', false)`,
        })
        .from(marketingCampaign)
        .where(where)
        .orderBy(desc(marketingCampaign.createdAt), desc(marketingCampaign.id))
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize);
      return {
        campaigns: await campaignViews(tx, rows, q.emailLayout === "1", q.headerImages === "1"),
        pagination: { page: q.page, pageSize: q.pageSize, total: total?.n ?? 0 },
        bookingInvitations: q.bookingInvitations ? true : undefined,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function createCampaign(db: Database, input: CampaignCreate, p: Principal) {
  requirePermission(p, "editCatalog");
  const { id, ...draft } = input;
  const fields = normalizeEmail(draft);
  const includeEmailLayout = fields.emailLayout !== undefined;
  const includeHeaderImage = fields.emailLayout?.headerImage !== undefined;
  const purpose = draftPurpose(fields);
  const digest = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  async function replay(connection: Connection) {
    const [previous] = await connection
      .select()
      .from(marketingCampaign)
      .where(eq(marketingCampaign.id, id));
    if (!previous) return;
    if (previous.createdBy !== p.userId || previous.requestDigest !== digest)
      throw new DomainError("invalid_state", "Campaign request already used");
    return (
      await campaignViews(connection, [previous], includeEmailLayout, includeHeaderImage)
    )[0]!;
  }
  // A retry must still return its receipt if the image provider is unavailable.
  if (fields.emailLayout?.headerImage) {
    const previous = await replay(db);
    if (previous) return previous;
  }
  const emailLayout = fields.emailLayout
    ? await normalizedHeader(fields.emailLayout)
    : fields.emailLayout;
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`campaign-create:${id}`},0))`,
    );
    const previous = await replay(tx);
    if (previous) return previous;
    const [row] = await tx
      .insert(marketingCampaign)
      .values({ id, ...fields, emailLayout, purpose, createdBy: p.userId, requestDigest: digest })
      .returning();
    if (!row) throw Error("Campaign insert failed");
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "marketing.campaign_created",
      entity: "marketing_campaign",
      entityId: id,
    });
    return (await campaignViews(tx, [row], includeEmailLayout, includeHeaderImage))[0]!;
  });
}
export async function updateCampaign(
  db: Database,
  id: string,
  input: CampaignUpdate,
  p: Principal,
  allowIdenticalReplay = false,
) {
  requirePermission(p, "editCatalog");
  const { version, ...draft } = input;
  const fields = normalizeEmail(draft);
  const includeEmailLayout = fields.emailLayout !== undefined;
  const includeHeaderImage = fields.emailLayout?.headerImage !== undefined;
  // Image conversion can call an external service. Recheck the version under
  // lock before applying the prepared pixels or inheriting a stored header.
  if (fields.emailLayout?.headerImage) {
    const snapshot = await campaignRow(db, id);
    const existing = campaignEmailLayoutSchema.nullable().parse(snapshot.emailLayout);
    fields.emailLayout = await normalizedHeader(fields.emailLayout, existing?.headerImage);
  }
  return db.transaction(async (tx) => {
    const current = await campaignRow(tx, id, true);
    if (draftPurpose(fields) !== current.purpose)
      throw new DomainError(
        "invalid_state",
        "Keep the reviewed type and audience of this campaign",
      );
    const mayReplay =
      (allowIdenticalReplay || includeHeaderImage) &&
      current.status === "draft" &&
      current.version === version + 1;
    if (current.version !== version && !mayReplay)
      throw new DomainError("version_conflict", "Campaign changed; reload before editing");
    if (current.status !== "draft")
      throw new DomainError(
        "invalid_state",
        "Only a draft can be edited; cancel or duplicate this campaign",
      );
    if (fields.emailLayout && !includeHeaderImage) {
      const existing = campaignEmailLayoutSchema.nullable().parse(current.emailLayout);
      if (existing?.headerImage !== undefined)
        fields.emailLayout = { ...fields.emailLayout, headerImage: existing.headerImage };
    }
    if (
      (allowIdenticalReplay || mayReplay) &&
      Object.entries(fields).every(([key, value]) =>
        isDeepStrictEqual(current[key as keyof typeof fields], value),
      )
    ) {
      return (await campaignViews(tx, [current], includeEmailLayout, includeHeaderImage))[0]!;
    }
    if (current.version !== version)
      throw new DomainError("version_conflict", "Campaign changed; reload before editing");
    if (
      current.emailLayout &&
      !includeEmailLayout &&
      (fields.emailBody !== current.emailBody || fields.channel === "sms")
    )
      throw new DomainError(
        "invalid_state",
        "Open the formatted campaign editor to change its email content",
      );
    const [row] = await tx
      .update(marketingCampaign)
      .set({ ...fields, version: version + 1 })
      .where(eq(marketingCampaign.id, id))
      .returning();
    if (!row) throw Error("Campaign update failed");
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "marketing.campaign_updated",
      entity: "marketing_campaign",
      entityId: id,
    });
    return (await campaignViews(tx, [row], includeEmailLayout, includeHeaderImage))[0]!;
  });
}
function requireContent(row: CampaignRow) {
  if (
    (row.channel === "email" || row.channel === "optimized") &&
    (!row.subject.trim() || !row.emailBody.trim())
  )
    throw new DomainError("validation_error", "Email needs a subject and message");
  if ((row.channel === "sms" || row.channel === "optimized") && !row.smsBody.trim())
    throw new DomainError("validation_error", "SMS needs a message");
  if (
    row.purpose === "booking_invitation" &&
    ((row.channel !== "sms" &&
      !campaignEmailHasBookingLink(
        row.emailBody,
        campaignEmailLayoutSchema.nullable().parse(row.emailLayout),
      )) ||
      (row.channel !== "email" && !row.smsBody.includes("{{booking_url}}")))
  )
    throw new DomainError(
      "validation_error",
      "Include the booking link in each invitation message",
    );
}
export async function previewCampaign(
  db: Database,
  id: string,
  p: Principal,
  config: NotificationConfig,
  now: Date,
) {
  requirePermission(p, "editCatalog");
  return db.transaction(
    async (tx) => {
      const row = await campaignRow(tx, id);
      requireContent(row);
      const audience = await campaignAudience(
        tx,
        { ...row, activatedAt: row.activatedAt ?? (row.trigger === "first_visit" ? now : null) },
        marketingCapabilities(config),
        now,
      );
      return {
        campaignId: row.id,
        version: row.version,
        audienceHash: audience.audienceHash,
        eligible: audience.recipients.length,
        email: audience.recipients.filter((row) => row.channel === "email").length,
        sms: audience.recipients.filter((row) => row.channel === "sms").length,
        excluded: audience.excluded,
        exclusions: audience.exclusions,
        sample: audience.recipients
          .slice(0, row.purpose === "booking_invitation" ? BOOKING_INVITATION_MAX_CONTACTS : 10)
          .map(({ clientId, name, channel }) => ({ clientId, name, channel })),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function queueCampaign(
  db: Database,
  id: string,
  input: CampaignQueue,
  p: Principal,
  config: NotificationConfig,
  now: Date,
) {
  requirePermission(p, "editCatalog");
  const queueDigest = createHash("sha256")
    .update(
      JSON.stringify({
        version: input.version,
        audienceHash: input.audienceHash,
        scheduledFor: input.scheduledFor,
      }),
    )
    .digest("hex");
  const capabilities = marketingCapabilities(config);
  if (!capabilities.worker || (!capabilities.email && !capabilities.sms))
    throw new DomainError("invalid_state", "Campaign delivery is not configured");
  const scheduled = input.scheduledFor ? new Date(input.scheduledFor) : now;
  return db.transaction(async (tx) => {
    const row = await campaignRow(tx, id, true);
    // Replays bind both the reviewed audience and the chosen delivery time.
    if (
      row.version === input.version + 1 &&
      ["scheduled", "active", "completed"].includes(row.status)
    ) {
      const [event] = await tx
        .select({ metadata: auditLog.metadata })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entity, "marketing_campaign"),
            eq(auditLog.entityId, id),
            inArray(auditLog.action, [
              "marketing.campaign_scheduled",
              "marketing.automation_activated",
            ]),
          ),
        )
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(1);
      if (event?.metadata.queueDigest !== queueDigest)
        throw new DomainError("invalid_state", "Delivery request changed; reload this campaign");
      return (await campaignViews(tx, [row]))[0]!;
    }
    if (
      scheduled.getTime() < now.getTime() - 60000 ||
      scheduled.getTime() > now.getTime() + 366 * 86400000
    )
      throw new DomainError("validation_error", "Choose a delivery date within the next year");
    if (row.version !== input.version)
      throw new DomainError("version_conflict", "Campaign changed; preview it again");
    if (row.status !== "draft")
      throw new DomainError("invalid_state", "This campaign is already queued");
    requireContent(row);
    if (
      (row.channel === "email" && !capabilities.email) ||
      (row.channel === "sms" && !capabilities.sms)
    )
      throw new DomainError("invalid_state", "The selected delivery channel is not configured");
    const audience = await campaignAudience(
      tx,
      { ...row, activatedAt: row.trigger === "first_visit" ? scheduled : null },
      capabilities,
      now,
    );
    if (audience.audienceHash !== input.audienceHash)
      throw new DomainError("version_conflict", "The audience changed; preview it again");
    if (row.trigger === "manual" && !audience.recipients.length)
      throw new DomainError(
        "validation_error",
        "No clients have permission and a configured delivery channel",
      );
    if (row.trigger === "manual") {
      const deliverAt = row.sendWindow
        ? alignToSendWindow(scheduled, row.sendWindow, (await getSalonSettings(tx)).timezone)
        : scheduled;
      for (let offset = 0; offset < audience.recipients.length; offset += 500)
        await tx
          .insert(marketingDelivery)
          .values(
            audience.recipients.slice(offset, offset + 500).map((recipient) => ({
              campaignId: id,
              clientId: recipient.clientId,
              channel: recipient.channel,
              occurrence: recipient.occurrence,
              scheduledFor: deliverAt,
            })),
          )
          .onConflictDoNothing();
    }
    const [saved] = await tx
      .update(marketingCampaign)
      .set({
        status: row.trigger === "manual" ? "scheduled" : "active",
        scheduledFor: scheduled,
        activatedAt: row.trigger === "manual" ? now : scheduled,
        evaluatedAt: null,
        version: row.version + 1,
      })
      .where(eq(marketingCampaign.id, id))
      .returning();
    if (!saved) throw Error("Campaign queue failed");
    await recordAudit(tx, {
      actorUserId: p.userId,
      action:
        row.trigger === "manual"
          ? "marketing.campaign_scheduled"
          : "marketing.automation_activated",
      entity: "marketing_campaign",
      entityId: id,
      metadata: {
        queueDigest,
        recipients: row.trigger === "manual" ? audience.recipients.length : 0,
        channel: row.channel,
      },
    });
    return (await campaignViews(tx, [saved]))[0]!;
  });
}
export async function cancelCampaign(db: Database, id: string, version: number, p: Principal) {
  requirePermission(p, "editCatalog");
  return db.transaction(async (tx) => {
    const row = await campaignRow(tx, id, true);
    if (row.status === "cancelled") return (await campaignViews(tx, [row]))[0]!;
    if (row.version !== version)
      throw new DomainError("version_conflict", "Campaign changed; reload before cancelling");
    await tx
      .update(marketingDelivery)
      .set({ status: "cancelled", reason: "campaign_cancelled" })
      .where(and(eq(marketingDelivery.campaignId, id), eq(marketingDelivery.status, "pending")));
    const [saved] = await tx
      .update(marketingCampaign)
      .set({ status: "cancelled", version: version + 1 })
      .where(eq(marketingCampaign.id, id))
      .returning();
    if (!saved) throw Error("Campaign cancel failed");
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "marketing.campaign_cancelled",
      entity: "marketing_campaign",
      entityId: id,
    });
    return (await campaignViews(tx, [saved]))[0]!;
  });
}
export async function campaignDeliveries(db: Database, id: string, q: CampaignQuery, p: Principal) {
  requirePermission(p, "editCatalog");
  return db.transaction(
    async (tx) => {
      await campaignRow(tx, id);
      const [total] = await tx
        .select({ n: count() })
        .from(marketingDelivery)
        .where(eq(marketingDelivery.campaignId, id));
      const rows = await tx
        .select({ delivery: marketingDelivery, name: clientProfile.name })
        .from(marketingDelivery)
        .innerJoin(clientProfile, eq(marketingDelivery.clientId, clientProfile.id))
        .where(eq(marketingDelivery.campaignId, id))
        .orderBy(desc(marketingDelivery.createdAt), desc(marketingDelivery.id))
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize);
      return {
        deliveries: rows.map(({ delivery: row, name }) => ({
          id: row.id,
          clientId: row.clientId,
          clientName: name,
          channel: row.channel,
          status: row.status,
          reason: row.reason,
          createdAt: row.createdAt.toISOString(),
          sentAt: row.sentAt?.toISOString() ?? null,
        })),
        pagination: { page: q.page, pageSize: q.pageSize, total: total?.n ?? 0 },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
