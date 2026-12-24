import { describe, expect, test } from "bun:test";
import { approvalFor } from "./service";

const now = new Date("2026-03-09T10:00:00Z");

describe("approvalFor", () => {
  test("only online bookings by clients wait for the salon", () => {
    const settings = { onlineApprovalRequired: true, onlineApprovalExpiryHours: null };
    expect(approvalFor(settings, "client", now)).toEqual({
      approvalState: "pending",
      approvalExpiresAt: null,
    });
    expect(approvalFor(settings, "staff", now)).toBeNull();
    expect(approvalFor(settings, "owner", now)).toBeNull();
  });

  test("the setting off books straight away", () => {
    expect(
      approvalFor({ onlineApprovalRequired: false, onlineApprovalExpiryHours: 12 }, "client", now),
    ).toBeNull();
  });

  test("an expiry turns into a deadline from the booking time", () => {
    expect(
      approvalFor({ onlineApprovalRequired: true, onlineApprovalExpiryHours: 12 }, "client", now)
        ?.approvalExpiresAt,
    ).toEqual(new Date("2026-03-09T22:00:00Z"));
  });
});
