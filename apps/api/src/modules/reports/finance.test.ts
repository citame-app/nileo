import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  reportClientsAtRiskSchema,
  reportDiscountsSchema,
  reportFiscalSchema,
  reportReceivablesSchema,
  reportStaffMethodsSchema,
  reportTipsSchema,
  reportTrendSchema,
} from "@sob/contracts";
import {
  appointment,
  appointmentService,
  cancellationFee,
  checkout,
  checkoutLine,
  checkoutPayment,
  checkoutRefund,
  checkoutReward,
  clientProfile,
  fiscalInvoice,
  waitlistEntry,
} from "@sob/db";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { discountParts } from "./finance";
import { trendMonths } from "./trend";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let ana: Actor;

beforeAll(async () => {
  t = await setupApiTest();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  [owner, ana] = await Promise.all([
    actor(t, "owner", "owner@example.com"),
    actor(t, "staff", "ana@example.com", { staffProfileId: f.anaId }),
  ]);
});

const get = async (who: Actor, path: string) => json(t.app, path, "GET", undefined, who.cookie);
const FEB = "from=2026-02-01&to=2026-02-28";

type Line = {
  kind?: string;
  description?: string;
  serviceId?: string;
  staffId?: string;
  amount: number;
  discount?: number;
  rate?: number;
  tax?: number;
};
async function receipt(options: {
  at: string;
  lines: Line[];
  tip?: number;
  staffId?: string;
  status?: "paid" | "void" | "open";
  clientId?: string;
}) {
  const subtotal = options.lines.reduce((s, l) => s + l.amount, 0);
  const discount = options.lines.reduce((s, l) => s + (l.discount ?? 0), 0);
  const tip = options.tip ?? 0;
  const [row] = await t.db
    .insert(checkout)
    .values({
      clientId: options.clientId ?? f.clientId,
      staffId: options.staffId ?? f.anaId,
      status: options.status ?? "paid",
      subtotalCents: subtotal,
      discountCents: discount,
      tipCents: tip,
      taxCents: options.lines.reduce((s, l) => s + (l.tax ?? 0), 0),
      totalCents: subtotal - discount + tip,
      fulfilledAt: options.status === "open" ? null : new Date(options.at),
      idempotencyKey: crypto.randomUUID(),
      requestHash: "fixture",
    })
    .returning({ id: checkout.id });
  if (!row) throw new Error("receipt fixture");
  await t.db.insert(checkoutLine).values(
    options.lines.map((l) => ({
      checkoutId: row.id,
      kind: l.kind ?? "service",
      serviceId: l.serviceId ?? null,
      staffId: l.staffId ?? null,
      description: l.description ?? "Haircut",
      quantity: 1,
      unitAmountCents: l.amount,
      discountCents: l.discount ?? 0,
      taxBasisPoints: l.rate ?? 0,
      taxCents: l.tax ?? 0,
    })),
  );
  return row.id;
}

let sequence = 0;
async function invoice(
  checkoutId: string,
  kind: "F1" | "F2" | "F3" | "R1" | "R5",
  issuedAt: string,
  breakdown: { taxBasisPoints: number; baseCents: number; taxCents: number }[],
  correctsId?: string,
  refundId?: string,
) {
  sequence += 1;
  const total = breakdown.reduce((s, b) => s + b.baseCents + b.taxCents, 0);
  const [row] = await t.db
    .insert(fiscalInvoice)
    .values({
      kind,
      series: kind,
      year: 2026,
      number: sequence,
      fullNumber: `${kind}2026-${sequence}`,
      checkoutId,
      correctsId: correctsId ?? null,
      refundId: refundId ?? null,
      issuedAt: new Date(issuedAt),
      issueDate: issuedAt.slice(0, 10),
      issuerName: "Salon",
      issuerTaxId: "B12345678",
      issuerAddress: "Calle 1",
      recipient: ["F1", "F3", "R1"].includes(kind)
        ? { name: "Empresa", taxId: "B87654321", address: "Calle 2" }
        : null,
      lines: [],
      breakdown,
      totalCents: total,
      taxCents: breakdown.reduce((s, b) => s + b.taxCents, 0),
      sequence,
      hash: `hash-${sequence}`,
      recordTimestamp: issuedAt,
      qrUrl: "https://example.test/qr",
      aeatPayload: "<xml/>",
    })
    .returning({ id: fiscalInvoice.id });
  if (!row) throw new Error("invoice fixture");
  return row.id;
}

type Method = typeof checkoutPayment.$inferInsert.method;
async function pay(checkoutId: string, amount: number, at: string, method: Method = "cash") {
  const [row] = await t.db
    .insert(checkoutPayment)
    .values({
      checkoutId,
      amountCents: amount,
      method,
      status: "succeeded",
      updatedAt: new Date(at),
      idempotencyKey: crypto.randomUUID(),
      requestHash: "fixture",
    })
    .returning({ id: checkoutPayment.id });
  if (!row) throw new Error("payment fixture");
  return row.id;
}
async function refund(paymentId: string, amount: number, at: string) {
  const [row] = await t.db
    .insert(checkoutRefund)
    .values({
      paymentId,
      amountCents: amount,
      status: "succeeded",
      updatedAt: new Date(at),
      reason: "Fixture",
      idempotencyKey: crypto.randomUUID(),
      requestHash: "fixture",
    })
    .returning({ id: checkoutRefund.id });
  return row?.id;
}

async function visit(options: {
  at: string;
  status: "booked" | "completed" | "cancelled" | "no_show";
  clientId?: string;
  staffId?: string;
  price?: number;
  createdAt?: string;
}) {
  const start = new Date(options.at);
  const [row] = await t.db
    .insert(appointment)
    .values({
      staffId: options.staffId ?? f.anaId,
      clientId: options.clientId ?? f.clientId,
      startsAt: start,
      endsAt: new Date(start.getTime() + 3_600_000),
      status: options.status,
      ...(options.createdAt ? { createdAt: new Date(options.createdAt) } : {}),
    })
    .returning({ id: appointment.id });
  if (!row) throw new Error("appointment fixture");
  await t.db.insert(appointmentService).values({
    appointmentId: row.id,
    serviceId: f.haircutId,
    position: 0,
    name: "Haircut",
    durationMinutes: 45,
    bufferMinutes: 15,
    priceCents: options.price ?? 3000,
    currency: "EUR",
  });
  return row.id;
}

test("fiscal report adds invoices and never-invoiced receipts by VAT rate", async () => {
  const plain = await receipt({
    at: "2026-02-10T15:00:00Z",
    tip: 500,
    lines: [
      { amount: 12100, rate: 2100, tax: 2100 },
      { amount: 1000, kind: "gift_card", description: "Tarjeta regalo" },
    ],
  });
  const paid = await pay(plain, 13600, "2026-02-10T15:00:00Z");
  // 6050 split 12100:1000 -> 5588 at 21 % (970 VAT) and 462 at 0 %.
  await refund(paid, 6050, "2026-02-20T15:00:00Z");
  const invoiced = await receipt({
    at: "2026-02-11T15:00:00Z",
    lines: [{ amount: 1210, rate: 2100, tax: 210 }],
  });
  const simplified = await invoice(invoiced, "F2", "2026-02-11T15:00:00Z", [
    { taxBasisPoints: 2100, baseCents: 1000, taxCents: 210 },
  ]);
  // Refunds of invoiced receipts count through their rectifying invoice only.
  const returned = await refund(
    await pay(invoiced, 1210, "2026-02-11T15:00:00Z"),
    605,
    "2026-02-12T15:00:00Z",
  );
  await invoice(
    invoiced,
    "R5",
    "2026-02-12T15:00:00Z",
    [{ taxBasisPoints: 2100, baseCents: -500, taxCents: -105 }],
    simplified,
    returned,
  );
  await invoice(
    invoiced,
    "F3",
    "2026-02-13T15:00:00Z",
    [{ taxBasisPoints: 2100, baseCents: 1000, taxCents: 210 }],
    simplified,
  );
  // Out of range, and a voided receipt.
  await invoice(
    await receipt({ at: "2026-03-01T15:00:00Z", lines: [{ amount: 1210, rate: 2100, tax: 210 }] }),
    "F2",
    "2026-03-01T15:00:00Z",
    [{ taxBasisPoints: 2100, baseCents: 1000, taxCents: 210 }],
  );
  await receipt({ at: "2026-02-15T15:00:00Z", status: "void", lines: [{ amount: 999 }] });

  const res = await get(owner, `/admin/reports/fiscal?${FEB}`);
  expect(res.status).toBe(200);
  const report = reportFiscalSchema.parse(await res.json());
  expect(report.source).toBe("mixed");
  expect(report.replacements).toBe(1);
  expect(report.rates).toEqual([
    { taxBasisPoints: 2100, baseCents: 5882, taxCents: 1235, totalCents: 7117, documents: 4 },
    { taxBasisPoints: 0, baseCents: 538, taxCents: 0, totalCents: 538, documents: 2 },
  ]);
  expect(report.totals).toEqual({
    baseCents: 6420,
    taxCents: 1235,
    totalCents: 7655,
    documents: 4,
  });
  expect(report.byKind.map((row) => [row.kind, row.documents, row.totalCents])).toEqual([
    ["F2", 1, 1210],
    ["R5", 1, -605],
    ["receipt", 1, 13100],
    ["receipt_refund", 1, -6050],
  ]);
  expect((await get(ana, `/admin/reports/fiscal?${FEB}`)).status).toBe(403);
});

test("tips are credited to the receipt's professional", async () => {
  await receipt({ at: "2026-02-10T15:00:00Z", tip: 500, lines: [{ amount: 1000 }] });
  await receipt({ at: "2026-02-11T15:00:00Z", tip: 300, lines: [{ amount: 1000 }] });
  await receipt({
    at: "2026-02-12T15:00:00Z",
    tip: 200,
    staffId: f.beaId,
    lines: [{ amount: 1000 }],
  });
  await receipt({ at: "2026-02-12T15:00:00Z", tip: 1000, status: "void", lines: [{ amount: 1 }] });
  await receipt({ at: "2026-03-01T15:00:00Z", tip: 1000, lines: [{ amount: 1 }] });
  const report = reportTipsSchema.parse(
    await (await get(owner, `/admin/reports/tips?${FEB}`)).json(),
  );
  expect(report).toMatchObject({ totalCents: 1000, receipts: 3 });
  expect(report.rows).toEqual([
    { staffId: f.anaId, displayName: "Ana", tipsCents: 800, receipts: 2, averageCents: 400 },
    { staffId: f.beaId, displayName: "Bea", tipsCents: 200, receipts: 1, averageCents: 200 },
  ]);
  const bea = reportTipsSchema.parse(
    await (await get(owner, `/admin/reports/tips?${FEB}&staffId=${f.beaId}`)).json(),
  );
  expect(bea.totalCents).toBe(200);
  expect((await get(ana, `/admin/reports/tips?${FEB}`)).status).toBe(403);
});

test("income is split by professional and payment method, net of refunds", async () => {
  // Ana sold the ticket and earned the tip; Bea did a third of the work.
  const shared = await receipt({
    at: "2026-02-10T15:00:00Z",
    tip: 500,
    lines: [{ amount: 6000 }, { amount: 3000, staffId: f.beaId }],
  });
  await pay(shared, 9500, "2026-02-10T15:00:00Z", "cash");
  const card = await receipt({
    at: "2026-02-11T15:00:00Z",
    staffId: f.beaId,
    lines: [{ amount: 4000 }],
  });
  const payment = await pay(card, 4000, "2026-02-11T15:00:00Z", "external_card");
  await refund(payment, 1000, "2026-02-12T15:00:00Z");
  // Stored value was income when it was sold, and March is another period.
  const gift = await receipt({ at: "2026-02-13T15:00:00Z", lines: [{ amount: 700 }] });
  await pay(gift, 700, "2026-02-13T15:00:00Z", "gift_card");
  const march = await receipt({ at: "2026-03-01T15:00:00Z", lines: [{ amount: 900 }] });
  await pay(march, 900, "2026-03-01T15:00:00Z", "cash");

  const report = reportStaffMethodsSchema.parse(
    await (await get(owner, `/admin/reports/staff-methods?${FEB}`)).json(),
  );
  expect(report.totalCents).toBe(12500);
  expect(report.methods).toEqual([
    { method: "cash", methodLabel: null, netCents: 9500 },
    { method: "external_card", methodLabel: null, netCents: 3000 },
  ]);
  expect(report.rows).toEqual([
    { staffId: f.anaId, displayName: "Ana", totalCents: 6500, netCents: [6500, 0] },
    { staffId: f.beaId, displayName: "Bea", totalCents: 6000, netCents: [3000, 3000] },
  ]);

  const bea = reportStaffMethodsSchema.parse(
    await (await get(owner, `/admin/reports/staff-methods?${FEB}&staffId=${f.beaId}`)).json(),
  );
  expect(bea.totalCents).toBe(6000);
  expect(bea.rows.map((row) => row.displayName)).toEqual(["Bea"]);
  expect((await get(ana, `/admin/reports/staff-methods?${FEB}`)).status).toBe(403);
});

test("a payment that does not divide evenly still adds up", async () => {
  const id = await receipt({
    at: "2026-02-10T15:00:00Z",
    lines: [{ amount: 1000 }, { amount: 1000, staffId: f.beaId }],
  });
  await pay(id, 333, "2026-02-10T15:00:00Z", "cash");
  const report = reportStaffMethodsSchema.parse(
    await (await get(owner, `/admin/reports/staff-methods?${FEB}`)).json(),
  );
  expect(report.totalCents).toBe(333);
  expect(report.rows.map((row) => row.totalCents).sort()).toEqual([166, 167]);
});

test("discounts split between rewards and manual amounts per professional and item", async () => {
  const rewarded = await receipt({
    at: "2026-02-10T15:00:00Z",
    lines: [
      { amount: 10000, discount: 1000, serviceId: f.haircutId },
      { amount: 5000, discount: 500, kind: "custom", description: "Champú", staffId: f.beaId },
    ],
  });
  await t.db.insert(checkoutReward).values({
    checkoutId: rewarded,
    clientId: f.clientId,
    kind: "points",
    name: "Puntos",
    pointsUsed: 90,
    discountCents: 900,
    state: "applied",
    expiresAt: new Date("2026-02-11T00:00:00Z"),
    idempotencyKey: crypto.randomUUID(),
    requestHash: "fixture",
  });
  await receipt({
    at: "2026-02-12T15:00:00Z",
    lines: [{ amount: 3000, discount: 300, serviceId: f.haircutId }],
  });
  const res = await get(owner, `/admin/reports/discounts?${FEB}`);
  expect(res.status).toBe(200);
  const report = reportDiscountsSchema.parse(await res.json());
  expect(report).toMatchObject({ totalCents: 1800, receipts: 2 });
  expect(report.bySource).toEqual([
    { source: "manual", amountCents: 900, count: 2 },
    { source: "points", amountCents: 900, count: 1 },
  ]);
  expect(report.byPromotion).toEqual([
    { source: "points", name: "Puntos", code: null, amountCents: 900, count: 1 },
  ]);
  expect(report.byStaff).toEqual([
    { staffId: f.anaId, displayName: "Ana", amountCents: 1300, count: 2 },
    { staffId: f.beaId, displayName: "Bea", amountCents: 500, count: 1 },
  ]);
  expect(report.byItem[0]).toEqual({
    kind: "service",
    itemId: f.haircutId,
    name: "Haircut",
    amountCents: 1300,
    count: 2,
  });
  const bea = reportDiscountsSchema.parse(
    await (await get(owner, `/admin/reports/discounts?${FEB}&staffId=${f.beaId}`)).json(),
  );
  expect(bea.totalCents).toBe(500);
});

test("discount parts keep membership discounts apart and cap the reward", () => {
  const base = {
    checkout_id: "c",
    kind: "service",
    item_id: null,
    description: "x",
    staff_id: null,
    display_name: null,
    reward_kind: "promotion" as const,
    reward_name: "Oferta",
    reward_code: "CODE",
    reward_cents: 5000,
  };
  const parts = discountParts([
    { ...base, discount: 700, membership: true },
    { ...base, discount: 300, membership: false },
  ]);
  expect(parts.map((p) => [p.source, p.amount])).toEqual([
    ["membership", 700],
    ["code", 300],
  ]);
});

test("trend covers twelve months and forecasts the current one", async () => {
  expect(trendMonths("2026-03")).toEqual([
    "2025-04",
    "2025-05",
    "2025-06",
    "2025-07",
    "2025-08",
    "2025-09",
    "2025-10",
    "2025-11",
    "2025-12",
    "2026-01",
    "2026-02",
    "2026-03",
  ]);
  await visit({ at: "2026-02-10T15:00:00Z", status: "completed" });
  await visit({ at: "2026-02-11T15:00:00Z", status: "cancelled" });
  await visit({ at: "2026-02-12T15:00:00Z", status: "no_show", staffId: f.beaId });
  await visit({ at: "2026-03-01T15:00:00Z", status: "completed" });
  await visit({ at: "2026-03-20T15:00:00Z", status: "booked", price: 3000 });
  await visit({ at: "2026-04-02T15:00:00Z", status: "booked" });
  const sale = await receipt({ at: "2026-02-15T15:00:00Z", lines: [{ amount: 5000 }] });
  await refund(await pay(sale, 5000, "2026-02-15T15:00:00Z"), 1000, "2026-02-16T15:00:00Z");
  await pay(
    await receipt({ at: "2026-03-01T15:00:00Z", lines: [{ amount: 2000 }] }),
    2000,
    "2026-03-01T15:00:00Z",
  );

  const res = await get(owner, "/admin/reports/trend");
  expect(res.status).toBe(200);
  const trend = reportTrendSchema.parse(await res.json());
  expect(trend.months.at(-2)).toEqual({
    month: "2026-02",
    appointments: 2,
    completed: 1,
    netCollectedCents: 4000,
  });
  expect(trend.months.at(-1)).toEqual({
    month: "2026-03",
    appointments: 1,
    completed: 1,
    netCollectedCents: 2000,
  });
  expect(trend.forecast).toEqual({
    month: "2026-03",
    appointments: 2,
    netCollectedCents: 5000,
    bookedValueCents: 3000,
    pendingPriceAppointments: 0,
  });
  const past = reportTrendSchema.parse(
    await (await get(owner, "/admin/reports/trend?month=2026-02")).json(),
  );
  expect(past.forecast).toBeNull();
  expect(past.months.at(-1)?.month).toBe("2026-02");

  const own = reportTrendSchema.parse(await (await get(ana, "/admin/reports/trend")).json());
  expect(own.months.at(-2)).toMatchObject({ appointments: 1, netCollectedCents: null });
  expect(own.forecast?.netCollectedCents).toBeNull();
});

test("clients at risk exceed 1.5 times their own interval; waitlist leads have not booked", async () => {
  const [late, regular, booked, single] = await t.db
    .insert(clientProfile)
    .values([{ name: "Late" }, { name: "Regular" }, { name: "Booked" }, { name: "Single" }])
    .returning({ id: clientProfile.id });
  if (!late || !regular || !booked || !single) throw new Error("clients");
  for (const at of ["2026-01-01", "2026-01-11", "2026-01-21"])
    await visit({ at: `${at}T15:00:00Z`, status: "completed", clientId: late.id });
  for (const at of ["2026-02-20", "2026-02-25"])
    await visit({ at: `${at}T15:00:00Z`, status: "completed", clientId: regular.id });
  for (const at of ["2026-01-01", "2026-01-11"])
    await visit({
      at: `${at}T15:00:00Z`,
      status: "completed",
      clientId: booked.id,
      staffId: f.beaId,
    });
  await visit({ at: "2026-03-10T15:00:00Z", status: "booked", clientId: booked.id });
  await visit({
    at: "2026-01-05T15:00:00Z",
    status: "completed",
    clientId: single.id,
    createdAt: "2026-01-01T00:00:00Z",
  });
  const entry = {
    serviceIds: [f.haircutId],
    serviceNames: ["Haircut"],
    fromDate: "2026-02-01",
    toDate: "2026-02-28",
    fromTime: "09:00",
    toTime: "18:00",
    timezone: "America/Argentina/Buenos_Aires",
    selectionHash: "x",
    requestHash: "x",
    createdBy: owner.userId,
    notBefore: new Date("2026-02-01T00:00:00Z"),
    createdAt: new Date("2026-02-01T00:00:00Z"),
  };
  const [lead] = await t.db
    .insert(waitlistEntry)
    .values([
      { ...entry, clientId: single.id, idempotencyKey: "a" },
      // Regular's appointments were created after joining the list (created now).
      { ...entry, clientId: regular.id, idempotencyKey: "b" },
      { ...entry, clientId: late.id, idempotencyKey: "c", state: "cancelled" },
    ])
    .returning({ id: waitlistEntry.id });

  const res = await get(owner, "/admin/reports/clients-at-risk");
  expect(res.status).toBe(200);
  const report = reportClientsAtRiskSchema.parse(await res.json());
  expect(report.asOf).toBe("2026-03-02");
  expect(report.clients).toEqual([
    {
      clientId: late.id,
      name: "Late",
      visits: 3,
      firstVisit: "2026-01-01",
      lastVisit: "2026-01-21",
      averageIntervalDays: 10,
      daysSinceLastVisit: 40,
      overdueDays: 25,
    },
  ]);
  expect(report.clientsTotal).toBe(1);
  expect(report.waitlist.map((row) => [row.entryId, row.name])).toEqual([
    [lead?.id ?? "", "Single"],
  ]);
  expect((await get(ana, "/admin/reports/clients-at-risk")).status).toBe(403);
});

test("receivables age unpaid past visits and pending fees", async () => {
  await visit({ at: "2026-02-20T15:00:00Z", status: "completed", price: 3000 });
  await visit({ at: "2026-01-10T15:00:00Z", status: "booked", price: 4500, staffId: f.beaId });
  await visit({ at: "2026-02-21T15:00:00Z", status: "no_show" });
  await visit({ at: "2026-03-05T15:00:00Z", status: "booked" });
  const paidVisit = await visit({ at: "2026-02-22T15:00:00Z", status: "completed", price: 1000 });
  const sale = await t.db
    .insert(checkout)
    .values({
      appointmentId: paidVisit,
      clientId: f.clientId,
      staffId: f.anaId,
      status: "paid",
      subtotalCents: 1000,
      totalCents: 1000,
      fulfilledAt: new Date("2026-02-22T16:00:00Z"),
      idempotencyKey: crypto.randomUUID(),
      requestHash: "fixture",
    })
    .returning({ id: checkout.id });
  await pay(sale[0]?.id ?? "", 1000, "2026-02-22T16:00:00Z");
  const missed = await visit({ at: "2025-11-01T15:00:00Z", status: "no_show" });
  await t.db.insert(cancellationFee).values({
    appointmentId: missed,
    clientId: f.clientId,
    staffId: f.anaId,
    kind: "no_show",
    feeCents: 2000,
    coveredCents: 0,
    amountCents: 2000,
  });

  const res = await get(owner, "/admin/reports/receivables?from=2025-10-01&to=2026-03-31");
  expect(res.status).toBe(200);
  const report = reportReceivablesSchema.parse(await res.json());
  expect(report).toMatchObject({ asOf: "2026-03-02", to: "2026-03-02", totalCents: 9500 });
  expect(report.rows.map((row) => [row.kind, row.date, row.bucket, row.amountCents])).toEqual([
    ["cancellation_fee", "2025-11-01", "over_90", 2000],
    ["appointment", "2026-01-10", "31_60", 4500],
    ["appointment", "2026-02-20", "0_30", 3000],
  ]);
  expect(report.buckets).toEqual([
    { bucket: "0_30", amountCents: 3000, items: 1 },
    { bucket: "31_60", amountCents: 4500, items: 1 },
    { bucket: "61_90", amountCents: 0, items: 0 },
    { bucket: "over_90", amountCents: 2000, items: 1 },
  ]);
  const bea = reportReceivablesSchema.parse(
    await (
      await get(
        owner,
        `/admin/reports/receivables?from=2025-10-01&to=2026-03-31&staffId=${f.beaId}`,
      )
    ).json(),
  );
  expect(bea.totalCents).toBe(4500);
  expect((await get(ana, "/admin/reports/receivables?from=2026-01-01&to=2026-03-01")).status).toBe(
    403,
  );
});
