import {
  type Appearance,
  type CalendarPreferences,
  calendarPreferencesSchema,
  DEFAULT_CALENDAR_PREFERENCES,
  DEFAULT_THEME_ID,
  findTheme,
  type UpdateProfileRequest,
} from "@sob/contracts";
import {
  clientProfile,
  type Database,
  user,
  userAppearance,
  userCalendarPreference,
} from "@sob/db";
import { eq } from "drizzle-orm";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";

/** Phone number stored on the caller's booking profile, if they have one. */
export async function getPhone(
  db: Pick<Database, "select">,
  principal: Principal,
): Promise<string | null> {
  if (!principal.clientId) return null;
  const [row] = await db
    .select({ phone: clientProfile.phone })
    .from(clientProfile)
    .where(eq(clientProfile.id, principal.clientId));
  return row?.phone ?? null;
}

/**
 * Self-service profile edit. The name lives on the login and is mirrored to the booking profile;
 * the phone exists only on the booking profile, so accounts without one cannot store a phone.
 */
export async function updateProfile(
  db: Database,
  principal: Principal,
  request: UpdateProfileRequest,
): Promise<void> {
  if (request.phone !== undefined && !principal.clientId) {
    throw new DomainError("validation_error", "phone: this account has no booking profile");
  }
  await db.transaction(async (tx) => {
    if (request.name !== undefined) {
      await tx.update(user).set({ name: request.name }).where(eq(user.id, principal.userId));
    }
    if (principal.clientId) {
      const changes: { name?: string; phone?: string | null } = {};
      if (request.name !== undefined) changes.name = request.name;
      if (request.phone !== undefined) changes.phone = request.phone;
      if (Object.keys(changes).length > 0) {
        await tx.update(clientProfile).set(changes).where(eq(clientProfile.id, principal.clientId));
      }
    }
  });
}

/** A theme that no longer ships falls back to the default instead of breaking the page. */
export async function getAppearance(db: Database, principal: Principal): Promise<Appearance> {
  const [row] = await db
    .select({ themeId: userAppearance.themeId })
    .from(userAppearance)
    .where(eq(userAppearance.userId, principal.userId));
  return { themeId: findTheme(row?.themeId)?.id ?? DEFAULT_THEME_ID };
}

export async function saveAppearance(
  db: Database,
  principal: Principal,
  { themeId }: Appearance,
): Promise<void> {
  await db
    .insert(userAppearance)
    .values({ userId: principal.userId, themeId })
    .onConflictDoUpdate({
      target: userAppearance.userId,
      set: { themeId, updatedAt: new Date() },
    });
}

/** How the person likes to open the calendar; the defaults until they choose. */
export async function getCalendarPreferences(
  db: Database,
  principal: Principal,
): Promise<CalendarPreferences> {
  const [row] = await db
    .select({
      defaultView: userCalendarPreference.defaultView,
      density: userCalendarPreference.density,
      filters: userCalendarPreference.filters,
    })
    .from(userCalendarPreference)
    .where(eq(userCalendarPreference.userId, principal.userId));
  if (!row) return DEFAULT_CALENDAR_PREFERENCES;
  const { filters, ...layout } = row;
  return filters
    ? calendarPreferencesSchema.parse({ ...layout, filters: JSON.parse(filters) })
    : layout;
}

export async function saveCalendarPreferences(
  db: Database,
  principal: Principal,
  preferences: CalendarPreferences,
): Promise<void> {
  const values = { ...preferences, filters: JSON.stringify(preferences.filters) };
  await db
    .insert(userCalendarPreference)
    .values({ userId: principal.userId, ...values })
    .onConflictDoUpdate({
      target: userCalendarPreference.userId,
      set: { ...values, updatedAt: new Date() },
    });
}
