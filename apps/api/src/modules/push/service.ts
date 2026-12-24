import {
  PUSH_NOTICE_KINDS,
  type PushDevice,
  type PushDeviceInput,
  type PushNoticeKind,
  type PushPreferences,
  type PushStatus,
  permissionsFor,
  staffAccessPresetSchema,
  type UpdatePushPreferences,
} from "@sob/contracts";
import {
  type Database,
  desktopDevice,
  pushDevice,
  pushJob,
  pushPreference,
  staffProfile,
  user,
} from "@sob/db";
import { and, asc, eq, inArray, isNotNull, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { requireRole } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import type { PushConfig } from "./config";

type DeviceRow = typeof pushDevice.$inferSelect;

/** Push is for the people who see the staff inbox: owners and staff. Clients are refused. */
export function requirePushAccount(principal: Principal) {
  requireRole(principal, "owner", "staff");
}

export function pushStatus(config: PushConfig | undefined): PushStatus {
  return { fcm: Boolean(config?.fcm), apns: Boolean(config?.apns) };
}

function view(row: DeviceRow): PushDevice {
  return {
    id: row.id,
    platform: row.platform,
    provider: row.provider,
    locale: row.locale,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    disabledAt: row.disabledAt?.toISOString() ?? null,
  };
}

export async function listPushDevices(db: Database, principal: Principal) {
  requirePushAccount(principal);
  const rows = await db
    .select()
    .from(pushDevice)
    .where(eq(pushDevice.userId, principal.userId))
    .orderBy(asc(pushDevice.createdAt), asc(pushDevice.id));
  return { devices: rows.map(view) };
}

/**
 * Registers or refreshes a device (idempotent `PUT`). The last registration of a token wins:
 * the same token under another id (the app was reinstalled, or another account signed in on
 * the phone) is removed, so one phone never receives another account's notices. Registering
 * again also re-enables a device whose token the provider had rejected.
 */
export async function registerPushDevice(
  db: Database,
  principal: Principal,
  config: PushConfig | undefined,
  id: string,
  input: PushDeviceInput,
  options: { now?: Date } = {},
): Promise<{ device: PushDevice; created: boolean }> {
  requirePushAccount(principal);
  if (!pushStatus(config)[input.provider])
    throw new DomainError(
      "invalid_state",
      `Push notifications through ${input.provider === "fcm" ? "Firebase" : "APNs"} are not configured on this server`,
    );
  const now = options.now ?? new Date();
  return db.transaction(async (tx) => {
    if (input.appDeviceId) {
      const [linked] = await tx
        .select({ id: desktopDevice.id })
        .from(desktopDevice)
        .where(
          and(
            eq(desktopDevice.id, input.appDeviceId),
            eq(desktopDevice.userId, principal.userId),
            isNull(desktopDevice.revokedAt),
          ),
        );
      if (!linked)
        throw new DomainError("validation_error", "appDeviceId is not a linked device of yours");
    }
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`push:${input.provider}:${input.token}`}, 0))`,
    );
    await tx
      .delete(pushDevice)
      .where(
        and(
          eq(pushDevice.provider, input.provider),
          eq(pushDevice.token, input.token),
          ne(pushDevice.id, id),
        ),
      );
    // An id is the app's own random UUID; reusing one under another account moves the device.
    await tx
      .delete(pushDevice)
      .where(and(eq(pushDevice.id, id), ne(pushDevice.userId, principal.userId)));
    const [existing] = await tx
      .select({ id: pushDevice.id })
      .from(pushDevice)
      .where(eq(pushDevice.id, id));
    const values = {
      userId: principal.userId,
      platform: input.platform,
      provider: input.provider,
      token: input.token,
      locale: input.locale,
      // Omitted keeps the current link; the app sends it once the device is linked.
      ...(input.appDeviceId ? { appDeviceId: input.appDeviceId } : {}),
      updatedAt: now,
      lastSeenAt: now,
      disabledAt: null,
      disabledReason: null,
    };
    const [row] = await tx
      .insert(pushDevice)
      .values({ id, ...values, createdAt: now })
      .onConflictDoUpdate({ target: pushDevice.id, set: values })
      .returning();
    if (!row) throw new Error("Push device write returned no row");
    return { device: view(row), created: !existing };
  });
}

export async function removePushDevice(db: Database, principal: Principal, id: string) {
  requirePushAccount(principal);
  await db
    .delete(pushDevice)
    .where(and(eq(pushDevice.id, id), eq(pushDevice.userId, principal.userId)));
}

async function readPreferences(db: Database | Tx, userId: string): Promise<PushPreferences> {
  const rows = await db.select().from(pushPreference).where(eq(pushPreference.userId, userId));
  const kinds = Object.fromEntries(PUSH_NOTICE_KINDS.map((kind) => [kind, true])) as Record<
    PushNoticeKind,
    boolean
  >;
  for (const row of rows) kinds[row.kind] = row.enabled;
  return { kinds };
}

export async function getPushPreferences(db: Database, principal: Principal) {
  requirePushAccount(principal);
  return readPreferences(db, principal.userId);
}

export async function updatePushPreferences(
  db: Database,
  principal: Principal,
  input: UpdatePushPreferences,
) {
  requirePushAccount(principal);
  const entries = Object.entries(input.kinds) as [PushNoticeKind, boolean][];
  return db.transaction(async (tx) => {
    for (const [kind, enabled] of entries) {
      await tx
        .insert(pushPreference)
        .values({ userId: principal.userId, kind, enabled })
        .onConflictDoUpdate({
          target: [pushPreference.userId, pushPreference.kind],
          set: { enabled, updatedAt: new Date() },
        });
    }
    return readPreferences(tx, principal.userId);
  });
}

/** Audit actions that put an item in the staff inbox (`calendar-inbox.ts`). */
const NOTICE_KIND_OF: Record<string, PushNoticeKind> = {
  "appointment.create": "new",
  "appointment.reschedule": "rescheduled",
  "appointment.cancel": "cancelled",
};

/** Presets whose holders see every calendar's notices (as `calendarInbox` decides). */
const ALL_CALENDAR_PRESETS = staffAccessPresetSchema.options.filter(
  (preset) => permissionsFor("staff", preset).allCalendars,
);

/**
 * Enqueues push deliveries for a staff inbox notice, on the caller's transaction (outbox, ADR
 * 0010): a rolled-back change leaves no job, a committed one cannot lose it. Recipients are the
 * accounts whose inbox shows the notice (owners, staff who see every calendar, and the
 * professional of the appointment), minus the person who made the change, on active devices
 * with that kind switched on. Other audit actions are ignored, so callers may pass any.
 */
export async function enqueueNoticePush(
  tx: Tx,
  notice: {
    id: string;
    action: string;
    actorUserId: string | null;
    appointmentId: string;
    staffId: string;
    now: Date;
  },
) {
  const kind = NOTICE_KIND_OF[notice.action];
  if (!kind) return 0;
  const devices = await tx
    .select({ id: pushDevice.id })
    .from(pushDevice)
    .innerJoin(user, eq(user.id, pushDevice.userId))
    .leftJoin(staffProfile, and(eq(staffProfile.userId, user.id), isNull(staffProfile.deletedAt)))
    .leftJoin(desktopDevice, eq(desktopDevice.id, pushDevice.appDeviceId))
    .where(
      and(
        isNull(pushDevice.disabledAt),
        // A revoked (or removed) app device link stops the pushes with it.
        or(
          isNull(pushDevice.appDeviceId),
          and(isNotNull(desktopDevice.id), isNull(desktopDevice.revokedAt)),
        ),
        notice.actorUserId ? ne(pushDevice.userId, notice.actorUserId) : undefined,
        or(
          eq(user.role, "owner"),
          and(
            eq(user.role, "staff"),
            or(
              eq(staffProfile.id, notice.staffId),
              ALL_CALENDAR_PRESETS.length
                ? inArray(staffProfile.accessPreset, ALL_CALENDAR_PRESETS)
                : undefined,
            ),
          ),
        ),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(pushPreference)
            .where(
              and(
                eq(pushPreference.userId, pushDevice.userId),
                eq(pushPreference.kind, kind),
                eq(pushPreference.enabled, false),
              ),
            ),
        ),
      ),
    );
  if (!devices.length) return 0;
  const inserted = await tx
    .insert(pushJob)
    .values(
      devices.map((device) => ({
        deviceId: device.id,
        noticeId: notice.id,
        kind,
        appointmentId: notice.appointmentId,
        scheduledFor: notice.now,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: pushJob.id });
  return inserted.length;
}
