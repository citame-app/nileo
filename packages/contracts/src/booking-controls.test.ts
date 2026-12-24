import { describe, expect, test } from "bun:test";
import {
  approvalDecisionSchema,
  clientCanReschedule,
  GROUP_BOOKING_MAX,
  groupBookingRequestSchema,
} from "./appointments";

const ID = "0190a1b2-0000-7000-8000-000000000001";
const STAFF = "0190a1b2-0000-7000-8000-000000000002";
const SERVICE = "0190a1b2-0000-7000-8000-000000000003";

const guest = (name: string) => ({ staffId: STAFF, serviceIds: [SERVICE], client: { name } });

describe("clientCanReschedule", () => {
  const now = new Date("2026-03-09T10:00:00Z");

  test("without a limit any future appointment can be moved", () => {
    expect(clientCanReschedule("2026-03-09T10:30:00Z", null, now)).toBe(true);
  });

  test("closes inside the minimum notice", () => {
    expect(clientCanReschedule("2026-03-10T09:00:00Z", 24, now)).toBe(false);
    expect(clientCanReschedule("2026-03-10T10:01:00Z", 24, now)).toBe(true);
  });

  test("past appointments are never rescheduled online", () => {
    expect(clientCanReschedule(new Date("2026-03-09T09:00:00Z"), 0, now)).toBe(false);
  });
});

describe("groupBookingRequestSchema", () => {
  const base = { id: ID, startsAt: "2026-03-09T13:00:00Z" };

  test("needs at least two people", () => {
    expect(groupBookingRequestSchema.safeParse({ ...base, guests: [guest("Ana")] }).success).toBe(
      false,
    );
    expect(
      groupBookingRequestSchema.safeParse({ ...base, guests: [guest("Ana"), guest("Leo")] })
        .success,
    ).toBe(true);
  });

  test("caps the group size", () => {
    const guests = Array.from({ length: GROUP_BOOKING_MAX + 1 }, (_, i) => guest(`P${i}`));
    expect(groupBookingRequestSchema.safeParse({ ...base, guests }).success).toBe(false);
  });
});

describe("approvalDecisionSchema", () => {
  test("accepts accept and reject with an optional message", () => {
    expect(approvalDecisionSchema.safeParse({ version: 1, decision: "accept" }).success).toBe(true);
    expect(
      approvalDecisionSchema.safeParse({ version: 1, decision: "reject", message: "Lo sentimos" })
        .success,
    ).toBe(true);
    expect(approvalDecisionSchema.safeParse({ version: 1, decision: "maybe" }).success).toBe(false);
  });
});
