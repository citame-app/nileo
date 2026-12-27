import { expect, test } from "bun:test";
import type { ReportTrend } from "@sob/contracts";
import { toCsv } from "../commerce/csv";
import {
  atRiskCsv,
  fiscalCsv,
  formatChange,
  percentChange,
  previousRange,
  receivablesCsv,
  staffMethodsCsv,
  tipsCsv,
  trendPoints,
} from "./finance-logic";

test("the previous period has the same length and ends the day before", () => {
  expect(previousRange({ from: "2026-03-01", to: "2026-03-31" })).toEqual({
    from: "2026-01-29",
    to: "2026-02-28",
  });
  expect(previousRange({ from: "2026-03-10", to: "2026-03-10" })).toEqual({
    from: "2026-03-09",
    to: "2026-03-09",
  });
});

test("percent change needs a previous value", () => {
  expect(percentChange(150, 100)).toBe(0.5);
  expect(percentChange(50, -100)).toBe(1.5);
  expect(percentChange(0, 0)).toBe(0);
  expect(percentChange(10, 0)).toBeNull();
  expect(percentChange(10, null)).toBeNull();
  expect(formatChange(0.5, "es-ES")).toContain("+50");
  expect(formatChange(-0.25, "en")).toBe("-25%");
  expect(formatChange(null, "en")).toBeNull();
});

test("fiscal CSV lists every rate, the totals and the document kinds", () => {
  const csv = toCsv(
    fiscalCsv({
      from: "2026-02-01",
      to: "2026-02-28",
      timezone: "Europe/Madrid",
      source: "invoices",
      rates: [
        { taxBasisPoints: 2100, baseCents: 1000, taxCents: 210, totalCents: 1210, documents: 1 },
      ],
      byKind: [{ kind: "F2", baseCents: 1000, taxCents: 210, totalCents: 1210, documents: 1 }],
      totals: { baseCents: 1000, taxCents: 210, totalCents: 1210, documents: 1 },
      replacements: 0,
    }),
  );
  expect(csv).toContain('"21","1000","210","1210","1","EUR"');
  expect(csv).toContain('"total","1000","210","1210","1","EUR"');
  expect(csv).toContain('"F2","1000","210","1210","1","EUR"');
});

test("tips, receivables and at-risk CSVs neutralize formulas", () => {
  expect(
    toCsv(
      tipsCsv({
        from: "2026-02-01",
        to: "2026-02-28",
        totalCents: 500,
        receipts: 1,
        rows: [
          { staffId: null, displayName: "=Ana", tipsCents: 500, receipts: 1, averageCents: 500 },
        ],
      }),
    ),
  ).toContain(`"'=Ana","500","1","500","EUR"`);
  const receivables = toCsv(
    receivablesCsv({
      asOf: "2026-03-02",
      from: "2026-01-01",
      to: "2026-03-02",
      totalCents: 3000,
      unknownAmounts: 1,
      buckets: [{ bucket: "0_30", amountCents: 3000, items: 2 }],
      rows: [
        {
          kind: "appointment",
          id: "0198f5a0-7b1c-7000-8000-000000000201",
          appointmentId: "0198f5a0-7b1c-7000-8000-000000000201",
          clientId: "0198f5a0-7b1c-7000-8000-000000000202",
          clientName: "Lucía",
          staffId: null,
          date: "2026-02-20",
          ageDays: 10,
          bucket: "0_30",
          amountCents: null,
          description: "Corte",
        },
      ],
    }),
  );
  expect(receivables).toContain('"0_30","3000","2","EUR"');
  expect(receivables).toContain('"2026-02-20","10","0_30"');
  const risk = toCsv(
    atRiskCsv({
      asOf: "2026-03-02",
      factor: 1.5,
      minVisits: 2,
      clients: [],
      clientsTotal: 0,
      waitlist: [
        {
          entryId: "0198f5a0-7b1c-7000-8000-000000000203",
          clientId: "0198f5a0-7b1c-7000-8000-000000000202",
          name: "+Lucía",
          serviceNames: ["Corte", "Color"],
          fromDate: "2026-02-01",
          toDate: "2026-02-28",
          state: "waiting",
          createdAt: "2026-02-01T10:00:00.000Z",
        },
      ],
      waitlistTotal: 1,
    }),
  );
  expect(risk).toContain(`"'+Lucía","Corte, Color"`);
});

test("trend points bridge the forecast from the previous month", () => {
  const months = Array.from({ length: 12 }, (_, i) => ({
    month: `2026-${String(i + 1).padStart(2, "0")}`,
    appointments: i,
    completed: i,
    netCollectedCents: i * 100,
  }));
  const trend: ReportTrend = {
    timezone: "Europe/Madrid",
    months,
    forecast: {
      month: "2026-12",
      appointments: 30,
      netCollectedCents: 9000,
      bookedValueCents: 7900,
      pendingPriceAppointments: 0,
    },
  };
  const points = trendPoints(trend);
  expect(points[9]?.forecastAppointments).toBeNull();
  expect(points[10]).toMatchObject({ forecastAppointments: 10, forecastNetCollected: 10 });
  expect(points[11]).toMatchObject({
    appointments: 11,
    netCollected: 11,
    forecastAppointments: 30,
    forecastNetCollected: 90,
  });
});

test("income by method exports one line per professional and method", () => {
  const rows = staffMethodsCsv(
    {
      from: "2026-02-01",
      to: "2026-02-28",
      totalCents: 700,
      methods: [
        { method: "cash", methodLabel: null, netCents: 900 },
        { method: "external_other", methodLabel: "Bizum", netCents: -200 },
      ],
      rows: [{ staffId: null, displayName: "=Ana", totalCents: 700, netCents: [900, -200] }],
    },
    (method) => method.methodLabel ?? "Cash",
  );
  expect(rows).toHaveLength(3);
  expect(toCsv(rows)).toContain(`"'=Ana","Cash","900","EUR"`);
  expect(toCsv(rows)).toContain(`"Bizum","-200","EUR"`);
});
