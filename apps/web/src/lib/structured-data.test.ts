import { expect, test } from "bun:test";
import { amenityFeatures, jsonLd, salonStructuredData } from "./structured-data";

const profile = {
  description: "Estética </script><script>alert(1)</script>",
  category: "Centro de estética",
  address: "Calle Mayor 1, Madrid",
  phone: "+34 600 000 000",
  email: "hola@example.es",
  website: "https://example.es",
  shop: null,
  instagram: "https://instagram.com/centro",
  rules: null,
  mobileService: false,
  amenities: [],
};

test("describes the salon with its booking action, hours and public images", () => {
  const data = salonStructuredData({
    origin: "https://nileo.example",
    name: "Centro",
    profile,
    openingSchedule: {
      weekly: [
        [],
        [
          { startTime: "09:00", endTime: "14:00" },
          { startTime: "16:00", endTime: "20:00" },
        ],
        [],
        [],
        [],
        [],
        [{ startTime: "10:00", endTime: "24:00" }],
      ],
      exceptions: [],
    },
    images: [
      {
        id: "0190d2d6-1111-7000-8000-000000000001",
        kind: "logo",
        version: "0190d2d6-1111-7000-8000-000000000002",
        alt: null,
        width: 10,
        height: 10,
      },
    ] as never,
  });
  expect(data).toMatchObject({
    "@type": "BeautySalon",
    url: "https://nileo.example/",
    telephone: "+34 600 000 000",
    sameAs: ["https://instagram.com/centro", "https://example.es"],
    logo: "https://nileo.example/api/salon/profile/images/0190d2d6-1111-7000-8000-000000000001/0190d2d6-1111-7000-8000-000000000002",
    potentialAction: {
      "@type": "ReserveAction",
      target: { urlTemplate: "https://nileo.example/book" },
    },
  });
  expect(data.openingHoursSpecification).toEqual([
    expect.objectContaining({
      dayOfWeek: "https://schema.org/Monday",
      opens: "09:00",
      closes: "14:00",
    }),
    expect.objectContaining({
      dayOfWeek: "https://schema.org/Monday",
      opens: "16:00",
      closes: "20:00",
    }),
    expect.objectContaining({ dayOfWeek: "https://schema.org/Saturday", closes: "23:59" }),
  ]);
});

test("the serialized block cannot close its script element", () => {
  const text = jsonLd(salonStructuredData({ origin: "https://nileo.example", name: "C", profile }));
  expect(text).not.toContain("</script");
  expect(text).not.toContain("<");
  expect(JSON.parse(text).description).toBe(profile.description);
});

test("an unpublished profile still exposes the name and booking action only", () => {
  const data = salonStructuredData({ origin: "https://nileo.example", name: "C", profile: null });
  expect(Object.keys(data).sort()).toEqual([
    "@context",
    "@id",
    "@type",
    "name",
    "potentialAction",
    "url",
  ]);
});

test("amenities become schema.org amenity features", () => {
  expect(amenityFeatures(["wifi", "bizum", "airConditioning"])).toEqual([
    { "@type": "LocationFeatureSpecification", name: "Wi-Fi", value: true },
    { "@type": "LocationFeatureSpecification", name: "Bizum", value: true },
    { "@type": "LocationFeatureSpecification", name: "Aire acondicionado", value: true },
  ]);
});
