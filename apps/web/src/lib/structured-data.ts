import type {
  BusinessAmenity,
  OpeningSchedule,
  PublicBusinessProfile,
  PublicProfileImage,
} from "@sob/contracts";
import { currentRequestContext } from "./api/request-context";
import { publicOrigin } from "./public-origin";

const DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/** Amenity names as the public page (in Spanish) states them, for `amenityFeature`. */
export const AMENITY_FEATURE_NAMES: Record<BusinessAmenity, string> = {
  wifi: "Wi-Fi",
  parking: "Aparcamiento",
  accessibleEntrance: "Entrada accesible",
  airConditioning: "Aire acondicionado",
  cardPayments: "Pago con tarjeta",
  bizum: "Bizum",
  childrenWelcome: "Se admiten niños",
  petsWelcome: "Se admiten mascotas",
};

/** schema.org `amenityFeature` entries for the salon's amenities. */
export function amenityFeatures(amenities: readonly BusinessAmenity[]) {
  return amenities.map((amenity) => ({
    "@type": "LocationFeatureSpecification",
    name: AMENITY_FEATURE_NAMES[amenity],
    value: true,
  }));
}

/**
 * schema.org description of the salon for search engines: business details, opening hours
 * and a ReserveAction pointing at the online booking page. Google, Bing and Meta read it
 * from the public home page; it carries only what the salon already publishes.
 */
export function salonStructuredData({
  origin,
  name,
  profile,
  openingSchedule,
  images = [],
}: {
  origin: string;
  name: string;
  profile: PublicBusinessProfile | null;
  openingSchedule?: OpeningSchedule;
  images?: PublicProfileImage[];
}) {
  const root = publicOrigin(origin);
  const image = (kind: PublicProfileImage["kind"]) =>
    images
      .filter((entry) => entry.kind === kind)
      .map((entry) => `${root}/api/salon/profile/images/${entry.id}/${entry.version}`);
  const hours = (openingSchedule?.weekly ?? []).flatMap((ranges, day) =>
    ranges.map((range) => ({
      "@type": "OpeningHoursSpecification",
      dayOfWeek: `https://schema.org/${DAYS[day]}`,
      opens: range.startTime,
      closes: range.endTime === "24:00" ? "23:59" : range.endTime,
    })),
  );
  const sameAs = [profile?.instagram, profile?.website, profile?.shop].filter(
    (link): link is string => Boolean(link),
  );
  const pictures = [...image("cover"), ...image("gallery")];
  const data: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "BeautySalon",
    "@id": `${root}/#salon`,
    name,
    url: `${root}/`,
    potentialAction: {
      "@type": "ReserveAction",
      target: {
        "@type": "EntryPoint",
        urlTemplate: `${root}/book`,
        inLanguage: "es-ES",
        actionPlatform: [
          "https://schema.org/DesktopWebPlatform",
          "https://schema.org/MobileWebPlatform",
        ],
      },
      result: { "@type": "Reservation", name: "Cita" },
    },
  };
  if (profile?.description) data.description = profile.description;
  if (profile?.phone) data.telephone = profile.phone;
  if (profile?.email) data.email = profile.email;
  if (profile?.address) data.address = profile.address;
  if (profile?.category) data.knowsAbout = profile.category;
  if (sameAs.length) data.sameAs = sameAs;
  if (hours.length) data.openingHoursSpecification = hours;
  if (profile?.amenities.length) {
    data.amenityFeature = amenityFeatures(profile.amenities);
    const payments = [
      ...(profile.amenities.includes("cardPayments") ? ["Tarjeta de crédito o débito"] : []),
      ...(profile.amenities.includes("bizum") ? ["Bizum"] : []),
    ];
    if (payments.length) data.paymentAccepted = ["Efectivo", ...payments].join(", ");
  }
  const [logo] = image("logo");
  if (logo) data.logo = logo;
  if (pictures.length) data.image = pictures;
  return data;
}

/** Safe inside a <script> element: no sequence can close it or start markup. */
export function jsonLd(data: unknown) {
  return JSON.stringify(data)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll(" ", "\\u2028")
    .replaceAll(" ", "\\u2029");
}

/** Origin for absolute links in server-rendered metadata. */
export function documentOrigin() {
  if (typeof window !== "undefined") return window.location.origin;
  const configured =
    currentRequestContext()?.api?.origin ??
    (typeof process !== "undefined" ? process.env.PUBLIC_URL : undefined);
  try {
    return configured ? publicOrigin(configured) : null;
  } catch {
    return null;
  }
}
