import { describe, expect, test } from "bun:test";
import type { CalendarServiceBadges } from "@sob/contracts";
import {
  type AppointmentFilters,
  DEFAULT_APPOINTMENT_FILTERS,
  isPaid,
  isRequested,
  matchesAppointmentFilters,
  rebookInitial,
} from "./filters";

const badge = (over: Partial<CalendarServiceBadges> = {}): CalendarServiceBadges => ({
  servicePosition: 0,
  requested: false,
  invoiced: false,
  paid: false,
  billingSource: null,
  internalNote: false,
  customerComment: false,
  ...over,
});
const filters = (over: Partial<AppointmentFilters> = {}): AppointmentFilters => ({
  ...DEFAULT_APPOINTMENT_FILTERS,
  ...over,
});

describe("calendar appointment filters", () => {
  test("paid means every service is paid; no badges means unpaid", () => {
    expect(isPaid({ serviceBadges: [badge({ paid: true }), badge({ paid: true })] })).toBe(true);
    expect(isPaid({ serviceBadges: [badge({ paid: true }), badge()] })).toBe(false);
    expect(isPaid({ serviceBadges: [] })).toBe(false);
    expect(isPaid({})).toBe(false);
  });

  test("requested means the client chose the professional for any service", () => {
    expect(isRequested({ serviceBadges: [badge(), badge({ requested: true })] })).toBe(true);
    expect(isRequested({ serviceBadges: [badge()] })).toBe(false);
    expect(isRequested({})).toBe(false);
  });

  test("the defaults hide cancelled appointments only", () => {
    const booked = { status: "booked" as const };
    expect(matchesAppointmentFilters(booked, DEFAULT_APPOINTMENT_FILTERS)).toBe(true);
    expect(matchesAppointmentFilters({ status: "cancelled" }, DEFAULT_APPOINTMENT_FILTERS)).toBe(
      false,
    );
  });

  test("several statuses can be picked at once", () => {
    const pick = filters({ statuses: ["completed", "cancelled"] });
    expect(matchesAppointmentFilters({ status: "completed" }, pick)).toBe(true);
    expect(matchesAppointmentFilters({ status: "cancelled" }, pick)).toBe(true);
    expect(matchesAppointmentFilters({ status: "booked" }, pick)).toBe(false);
  });

  test("payment and staff choice narrow the list", () => {
    const paidRequested = {
      status: "booked" as const,
      serviceBadges: [badge({ paid: true, requested: true })],
    };
    const unpaidAuto = { status: "booked" as const, serviceBadges: [badge()] };
    expect(matchesAppointmentFilters(paidRequested, filters({ payment: "paid" }))).toBe(true);
    expect(matchesAppointmentFilters(unpaidAuto, filters({ payment: "paid" }))).toBe(false);
    expect(matchesAppointmentFilters(unpaidAuto, filters({ payment: "unpaid" }))).toBe(true);
    expect(matchesAppointmentFilters(paidRequested, filters({ staffChoice: "requested" }))).toBe(
      true,
    );
    expect(matchesAppointmentFilters(paidRequested, filters({ staffChoice: "automatic" }))).toBe(
      false,
    );
    expect(matchesAppointmentFilters(unpaidAuto, filters({ staffChoice: "automatic" }))).toBe(true);
  });
});

describe("rebooking", () => {
  test("copies the client, services and professional, never the time", () => {
    expect(
      rebookInitial(
        {
          clientId: "c1",
          clientName: "Lucía",
          staffId: "s1",
          services: [{ serviceId: "a" }, { serviceId: null }, { serviceId: "b" }] as never,
        },
        "2026-03-10",
      ),
    ).toEqual({
      date: "2026-03-10",
      staffId: "s1",
      clientId: "c1",
      clientName: "Lucía",
      serviceIds: ["a", "b"],
    });
  });
});
