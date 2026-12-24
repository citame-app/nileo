import { describe, expect, test } from "bun:test";
import { parseOptionalHours } from "../settings/online-booking-controls";
import { emptyGuest, guestRequest } from "./group-guests";

const STAFF = "01900000-0000-7000-8000-000000000001";
const SERVICE = "01900000-0000-7000-8000-000000000002";
const CLIENT = "01900000-0000-7000-8000-000000000003";

describe("parseOptionalHours", () => {
  test("blank clears the limit", () => {
    expect(parseOptionalHours("  ", 168)).toBeNull();
  });

  test("accepts whole hours inside the range only", () => {
    expect(parseOptionalHours("24", 168)).toBe(24);
    expect(parseOptionalHours("0", 168)).toBeUndefined();
    expect(parseOptionalHours("169", 168)).toBeUndefined();
    expect(parseOptionalHours("1.5", 168)).toBeUndefined();
  });
});

describe("guestRequest", () => {
  test("an incomplete guest is not sent", () => {
    expect(guestRequest(emptyGuest(STAFF))).toBeNull();
    expect(guestRequest({ ...emptyGuest(STAFF), serviceIds: [SERVICE] })).toBeNull();
  });

  test("an existing client is sent by id", () => {
    expect(guestRequest({ ...emptyGuest(STAFF), clientId: CLIENT, serviceIds: [SERVICE] })).toEqual(
      { clientId: CLIENT, staffId: STAFF, serviceIds: [SERVICE] },
    );
  });

  test("a new person is sent inline, phone only when given", () => {
    expect(
      guestRequest({
        ...emptyGuest(STAFF),
        clientMode: "new",
        newName: " Leo ",
        serviceIds: [SERVICE],
      }),
    ).toEqual({ client: { name: "Leo" }, staffId: STAFF, serviceIds: [SERVICE] });
  });
});
