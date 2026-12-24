import { describe, expect, test } from "bun:test";
import type { ReportSummary } from "@sob/contracts";
import { csvCell, formatRate, presetRange, reportToCsv } from "./logic";

describe("presetRange", () => {
  const today = "2026-03-18";
  test("rolling presets end today", () => {
    expect(presetRange("today", today)).toEqual({ from: "2026-03-18", to: "2026-03-18" });
    expect(presetRange("last7", today)).toEqual({ from: "2026-03-12", to: "2026-03-18" });
    expect(presetRange("last30", today)).toEqual({ from: "2026-02-17", to: "2026-03-18" });
  });

  test("calendar month presets", () => {
    expect(presetRange("thisMonth", today)).toEqual({ from: "2026-03-01", to: "2026-03-31" });
    expect(presetRange("lastMonth", today)).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(presetRange("lastMonth", "2026-01-10")).toEqual({
      from: "2025-12-01",
      to: "2025-12-31",
    });
  });
});

describe("formatRate", () => {
  test("a null rate has no basis", () => {
    expect(formatRate(null, "en")).toBe("—");
    expect(formatRate(0.25, "en")).toBe("25%");
    expect(formatRate(0.3333, "es-ES")).toBe("33\u00a0%");
  });
});

describe("csvCell", () => {
  test("quotes commas, quotes and newlines; neutralizes spreadsheet formulas", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('a "b", c')).toBe('"a ""b"", c"');
    expect(csvCell("two\nlines")).toBe('"two\nlines"');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell(12.5)).toBe("12.5");
  });
});

const summary: ReportSummary = {
  from: "2026-03-09",
  to: "2026-03-10",
  timezone: "America/Argentina/Buenos_Aires",
  staffId: null,
  totals: {
    appointments: 3,
    byStatus: { booked: 0, completed: 2, cancelled: 0, no_show: 1 },
    revenueCents: 2_500_000,
    noShowRate: 1 / 3,
  },
  series: [
    {
      date: "2026-03-09",
      appointments: 2,
      byStatus: { booked: 0, completed: 1, cancelled: 0, no_show: 1 },
      revenueCents: 1_500_000,
    },
    {
      date: "2026-03-10",
      appointments: 1,
      byStatus: { booked: 0, completed: 1, cancelled: 0, no_show: 0 },
      revenueCents: 1_000_000,
    },
  ],
  topServices: [{ serviceId: null, name: "Haircut, short", count: 1, revenueCents: 1_500_000 }],
  perStaff: [
    {
      staffId: "0198f5a0-7b1c-7000-8000-000000000201",
      displayName: "Ana",
      appointments: 3,
      byStatus: { booked: 0, completed: 2, cancelled: 0, no_show: 1 },
      revenueCents: 2_500_000,
      noShowRate: 1 / 3,
    },
  ],
};

describe("reportToCsv", () => {
  const csv = reportToCsv(summary);
  const lines = csv.split("\r\n");

  test("exports the daily series, top services and per-staff blocks with machine-readable numbers", () => {
    expect(lines[0]).toBe("date,appointments,booked,completed,cancelled,no_show,revenue");
    expect(lines[1]).toBe("2026-03-09,2,0,1,0,1,15000.00");
    expect(lines[2]).toBe("2026-03-10,1,0,1,0,0,10000.00");
    expect(csv).toContain('service,completed,revenue\r\n"Haircut, short",1,15000.00');
    expect(csv).toContain(
      "staff,appointments,completed,no_show,no_show_rate,revenue\r\nAna,3,2,1,0.3333,25000.00",
    );
  });

  test("starts with a UTF-8 friendly plain text and ends with a newline", () => {
    expect(csv.endsWith("\r\n")).toBe(true);
  });

  test("exports zero and uncomputable occupancy distinctly and accepts an older response", () => {
    expect(csv).not.toContain("scheduled_minutes");
    const [member] = summary.perStaff;
    if (!member) throw new Error("Missing staff fixture");
    const values = {
      scheduledMinutes: 540,
      blockedMinutes: 0,
      reservedMinutes: 0,
      completedMinutes: 0,
      noShowMinutes: 0,
      occupancyRate: 0,
    };
    const exported = reportToCsv({
      ...summary,
      perStaff: [
        { ...member, occupancy: values },
        {
          ...member,
          displayName: "Bea",
          occupancy: { ...values, blockedMinutes: 540, occupancyRate: null },
        },
        { ...member, displayName: "Older response" },
      ],
    });
    expect(exported).toContain("Ana,540,0,0,0,0,0.0000\r\nBea,540,540,0,0,0,\r\n");
    expect(exported).not.toContain("Older response,540");
  });

  test("exports counts for pending prices separately from numeric amounts", () => {
    const withPending = reportToCsv({
      ...summary,
      totals: { ...summary.totals, unpricedServices: 1 },
      series: [{ ...summary.series[0]!, unpricedServices: 1 }],
      topServices: [
        { serviceId: null, name: "Pending care", count: 1, revenueCents: 0, unpricedServices: 1 },
        { serviceId: null, name: "Free care", count: 1, revenueCents: 0 },
      ],
      perStaff: [{ ...summary.perStaff[0]!, unpricedServices: 1 }],
    });
    expect(withPending).toContain("2026-03-09,2,0,1,0,1,15000.00,1");
    expect(withPending).toContain(
      "service,completed,revenue,unpriced_services\r\nPending care,1,0.00,1\r\nFree care,1,0.00,0",
    );
    expect(withPending).toContain("Ana,3,2,1,0.3333,25000.00,1");
  });
});
