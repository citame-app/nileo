import type { PushData, PushNoticeKind } from "@sob/contracts";
import { appointment, auditLog, clientProfile, type Database } from "@sob/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { loadSnapshots } from "../appointments/service";
import { getSalonSettings } from "../settings/service";

type Locale = "en" | "es-ES";

/** Same wording as the web inbox (`calendar.live.*` in apps/web/src/i18n). */
const TITLES: Record<Locale, Record<PushNoticeKind, string>> = {
  en: {
    new: "You have a new appointment!",
    rescheduled: "Appointment rescheduled",
    cancelled: "Appointment cancelled",
  },
  "es-ES": {
    new: "¡Tienes una cita nueva!",
    rescheduled: "Cita cambiada de hora",
    cancelled: "Cita cancelada",
  },
};

/** What a staff inbox entry shows, read fresh when sending. */
export interface NoticeFacts {
  id: string;
  kind: PushNoticeKind;
  appointmentId: string;
  staffId: string;
  /** The time the notice is about: the new start of a move, the booked start otherwise. */
  startsAt: Date;
  clientName: string;
  serviceNames: string[];
  timeZone: string;
}

/**
 * Loads a notice the way `calendarInbox` presents it. Null when it is gone from the inbox: the
 * appointment or the client profile was deleted.
 */
export async function loadNotice(
  db: Database,
  noticeId: string,
  kind: PushNoticeKind,
): Promise<NoticeFacts | null> {
  const [row] = await db
    .select({ event: auditLog, booking: appointment, clientName: clientProfile.name })
    .from(auditLog)
    .innerJoin(appointment, eq(auditLog.entityId, sql<string>`${appointment.id}::text`))
    .innerJoin(clientProfile, eq(appointment.clientId, clientProfile.id))
    .where(
      and(
        eq(auditLog.id, noticeId),
        eq(auditLog.entity, "appointment"),
        isNull(appointment.deletedAt),
        isNull(clientProfile.deletedAt),
      ),
    );
  if (!row) return null;
  const scheduled = kind === "new" ? row.event.metadata.startsAt : row.event.metadata.to;
  const startsAt =
    typeof scheduled === "string" && Number.isFinite(Date.parse(scheduled))
      ? new Date(scheduled)
      : row.booking.startsAt;
  const snapshots = await loadSnapshots(db, [row.booking.id]);
  const settings = await getSalonSettings(db);
  return {
    id: row.event.id,
    kind,
    appointmentId: row.booking.id,
    staffId: row.booking.staffId,
    startsAt,
    clientName: row.clientName,
    serviceNames: (snapshots.get(row.booking.id) ?? []).map((s) => s.name),
    timeZone: settings.timezone,
  };
}

export interface RenderedPush {
  title: string;
  body: string;
  data: PushData;
  /** Groups notifications of one kind (APNs `thread-id`). */
  threadId: string;
  /** Replaces a repeated delivery of the same notice instead of showing it twice. */
  collapseId: string;
}

/** Title and body in the device's language; `data` holds ids only. */
export function renderPush(notice: NoticeFacts, locale: Locale): RenderedPush {
  const when = new Intl.DateTimeFormat(locale, {
    timeZone: notice.timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(notice.startsAt);
  return {
    title: TITLES[locale][notice.kind],
    body: [when, notice.clientName, notice.serviceNames.join(", ")].filter(Boolean).join(" · "),
    data: {
      type: "calendar_notice",
      kind: notice.kind,
      noticeId: notice.id,
      appointmentId: notice.appointmentId,
    },
    threadId: `calendar-notice-${notice.kind}`,
    collapseId: notice.id,
  };
}
