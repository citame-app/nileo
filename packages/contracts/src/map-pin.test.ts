import { expect, test } from "bun:test";
import { businessProfileChangesSchema, parsePublicMapPin } from "./salon";

test("owner may publish or clear one complete public map pin", () => {
  expect(parsePublicMapPin("40.4168, -3.7038")).toEqual({ lat: 40.4168, lng: -3.7038 });
  expect(parsePublicMapPin("0,0")).toEqual({ lat: 0, lng: 0 });
  expect(businessProfileChangesSchema.parse({ mapPin: null })).toEqual({ mapPin: null });
  for (const mapPin of ["", "40.34", ",", "0,181", "90,0", "NaN,3", "40,3,-3,7"]) {
    expect(businessProfileChangesSchema.safeParse({ mapPin }).success).toBe(false);
  }
});
