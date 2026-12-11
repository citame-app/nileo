import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { AppDeps } from "../../app";
import { getBookingPolicy } from "../booking-protection/policy";
import { applicableIntakeForms } from "../clients/intake";
import { publicReviews } from "../reputation/reviews";
import { listServices } from "../services/service";
import { listStaff } from "../staff/service";
import { reviewPublicProfile } from "./profile-media";
import { getSalonSettings } from "./service";

function sign(secret: string, origin: string, claim: string) {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["citame.cloud.link.v1", origin, claim]))
    .digest("base64url");
}
export function cloudProof(secret: string, origin: string, now: number, owner: string) {
  const claim = [now + 300000, randomUUID(), Buffer.from(owner).toString("base64url")].join(".");
  return claim + "." + sign(secret, origin, claim);
}
export function checkCloudProof(secret: string, origin: string, proof: string, now: number) {
  const [expires, nonce, owner, mac, extra] = proof.split(".");
  if (
    !expires ||
    !nonce ||
    !owner ||
    !mac ||
    extra !== undefined ||
    !Number.isSafeInteger(Number(expires)) ||
    Number(expires) <= now
  )
    return false;
  const expected = Buffer.from(sign(secret, origin, [expires, nonce, owner].join(".")));
  const supplied = Buffer.from(mac);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}
export async function cloudListing(db: AppDeps["db"], now: Date, embedded = false) {
  const salon = await getSalonSettings(db);
  const policy = await getBookingPolicy(db);
  const deposit = policy.enabled && !policy.cloudCashAllowed;
  if (!salon.onlineBookingEnabled || (deposit && !embedded)) return null;
  const { profile, images } = await reviewPublicProfile(db);
  if (!profile?.address || !profile.category) return null;
  const [catalog, staff, reviews] = await Promise.all([
    listServices(db),
    listStaff(db),
    publicReviews(db, { limit: 1 }, now),
  ]);
  const forms = (await applicableIntakeForms(db, catalog)).filter(
    (f) => f.definition.requiredAtBooking,
  );
  if (forms.some((f) => f.definition.allServices)) return null;
  const restricted = new Set(forms.flatMap((f) => f.definition.serviceIds));
  const services = catalog
    .filter(
      (s) =>
        !(deposit && (s.priceType === "hidden" || s.priceType === "variable")) &&
        !restricted.has(s.id) &&
        !(s.catalog?.kind === "variant" && restricted.has(s.catalog.parentServiceId)) &&
        staff.some((p) => p.serviceIds.includes(s.id)),
    )
    .filter((s) => s.catalog?.kind !== "addon" && s.currency.toUpperCase() === "EUR")
    .map((s) => ({
      id: s.id,
      name: s.name,
      minutes: s.durationMinutes,
      ...(s.priceType === "hidden" || s.priceType === "variable" || s.priceType === "free"
        ? {}
        : {
            baseCents: s.priceCents,
            staffPrices: s.staffPrices?.filter((p) =>
              staff.some((member) => member.id === p.staffId && member.serviceIds.includes(s.id)),
            ),
          }),
      cents:
        s.priceType === "hidden" || s.priceType === "variable"
          ? null
          : s.priceType === "free"
            ? 0
            : Math.min(
                ...staff
                  .filter((p) => p.serviceIds.includes(s.id))
                  .map(
                    (p) =>
                      s.staffPrices?.find((price) => price.staffId === p.id)?.priceCents ??
                      s.priceCents,
                  ),
              ),
      variable: s.priceType === "variable" || s.priceType === "from",
      from: s.priceType === "from" || !!s.staffPrices?.length,
    }));
  if (!services.length) return null;
  const cover =
    images?.find((i) => i.kind === "cover") ?? images?.find((i) => i.kind === "gallery");
  return {
    ...(deposit
      ? {
          deposit: {
            version: policy.version,
            kind: policy.depositKind,
            value: policy.depositValue,
            hold: policy.holdMinutes,
            window: policy.cancellationWindowMinutes,
            late: policy.lateCancellationBasisPoints,
            noShow: policy.noShowBasisPoints,
          },
        }
      : {}),
    cash: policy.cloudCashAllowed === true,
    name: salon.name,
    timezone: salon.timezone,
    staff: staff.map(({ id, displayName, serviceIds }) => ({ id, displayName, serviceIds })),
    address: profile.address,
    category: profile.category,
    cover: cover ? { id: cover.id, version: cover.version } : null,
    rating: reviews.average,
    reviews: reviews.total,
    services,
  };
}
