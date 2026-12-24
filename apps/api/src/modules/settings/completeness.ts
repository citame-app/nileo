import { type ProfileCompleteness, profileCompleteness } from "@sob/contracts";
import {
  type Database,
  salonProfileMedia,
  service,
  serviceStaff,
  staffPortrait,
  staffProfile,
} from "@sob/db";
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { getSalonSettings, toReviewedSettings } from "./service";

/**
 * The public profile checklist: photos, description, hours, priced services, staff portraits,
 * address, social links and amenities. Counts only what clients can see.
 */
export async function readProfileCompleteness(db: Database): Promise<ProfileCompleteness> {
  const settings = toReviewedSettings(await getSalonSettings(db));
  const profile = settings.businessProfile;
  const [photos] = await db
    .select({ n: count() })
    .from(salonProfileMedia)
    .where(
      and(
        eq(salonProfileMedia.published, true),
        inArray(salonProfileMedia.kind, ["cover", "gallery"]),
      ),
    );
  const bookable = and(
    eq(service.active, true),
    eq(service.onlineBooking, true),
    isNull(service.deletedAt),
    sql`${service.catalogKind} <> 'addon'`,
  );
  const [services] = await db
    .select({
      n: count(),
      unpriced: sql<number>`count(*) filter (where ${service.priceCents} = 0)::int`,
    })
    .from(service)
    .where(bookable);
  const staff = await db
    .select({ id: staffProfile.id, photo: staffPortrait.published })
    .from(staffProfile)
    .leftJoin(staffPortrait, eq(staffPortrait.staffId, staffProfile.id))
    .where(
      and(
        eq(staffProfile.active, true),
        sql`exists(select 1 from ${serviceStaff} where ${serviceStaff.staffId} = ${staffProfile.id})`,
      ),
    );
  const weekly = settings.openingSchedule?.weekly;
  return profileCompleteness({
    publishedPhotos: photos?.n ?? 0,
    description: profile?.description ?? null,
    weeklyHours: Boolean(weekly?.some((ranges) => ranges.length > 0)),
    bookableServices: services?.n ?? 0,
    servicesWithoutPrice: Number(services?.unpriced ?? 0),
    activeStaff: staff.length,
    staffWithoutPhoto: staff.filter((row) => row.photo !== true).length,
    address: profile?.address ?? null,
    socialLinks: [profile?.instagram, profile?.website, profile?.shop].filter(Boolean).length,
    amenities: profile?.amenities.length ?? 0,
    published: profile?.published ?? false,
  });
}
