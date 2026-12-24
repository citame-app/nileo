import { expect, test } from "bun:test";
import { profileCompleteness } from "./salon";
import { generalTaxRate, TAX_NAMES, taxExemptionSchema, taxRatesFor } from "./tax";

test("each regime offers its own rates, general rate first", () => {
  expect(taxRatesFor("iva")).toEqual([2100, 1000, 400, 0]);
  expect(generalTaxRate("igic")).toBe(700);
  expect(generalTaxRate("ipsi")).toBe(400);
  expect(taxRatesFor("igic", 2100)).toContain(2100);
  expect(taxRatesFor("igic", 700)).toHaveLength(taxRatesFor("igic").length);
  expect(TAX_NAMES.igic).toBe("IGIC");
});

test("only E1–E6 are exemption causes", () => {
  expect(taxExemptionSchema.safeParse("E1").success).toBe(true);
  expect(taxExemptionSchema.safeParse("E6").success).toBe(true);
  expect(taxExemptionSchema.safeParse("E7").success).toBe(false);
  expect(taxExemptionSchema.safeParse("N1").success).toBe(false);
});

test("profile completeness counts what is done", () => {
  const empty = profileCompleteness({
    publishedPhotos: 0,
    description: " ",
    weeklyHours: false,
    bookableServices: 0,
    servicesWithoutPrice: 0,
    activeStaff: 0,
    staffWithoutPhoto: 0,
    address: null,
    socialLinks: 0,
    amenities: 0,
    published: false,
  });
  expect(empty.done).toBe(0);
  expect(empty.percent).toBe(0);
  expect(empty.total).toBe(8);

  const full = profileCompleteness({
    publishedPhotos: 3,
    description: "Peluquería de barrio",
    weeklyHours: true,
    bookableServices: 4,
    servicesWithoutPrice: 0,
    activeStaff: 2,
    staffWithoutPhoto: 0,
    address: "Calle Mayor 1",
    socialLinks: 1,
    amenities: 2,
    published: true,
  });
  expect(full.percent).toBe(100);

  const partial = profileCompleteness({
    publishedPhotos: 2,
    description: "x",
    weeklyHours: true,
    bookableServices: 4,
    servicesWithoutPrice: 1,
    activeStaff: 2,
    staffWithoutPhoto: 1,
    address: "x",
    socialLinks: 0,
    amenities: 0,
    published: true,
  });
  const photos = partial.items.find((item) => item.key === "photos");
  expect(photos).toEqual({ key: "photos", done: false, count: 2, target: 3 });
  expect(partial.items.find((item) => item.key === "servicePrices")?.count).toBe(3);
  expect(partial.done).toBe(3);
});
