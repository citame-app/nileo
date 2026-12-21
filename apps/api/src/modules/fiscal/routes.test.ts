import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { CheckoutInvoices, FiscalInvoicePage, FiscalSettings } from "@sob/contracts";
import {
  appointment,
  appointmentService,
  checkoutPayment,
  checkoutRefund,
  fiscalInvoice,
  fiscalSettings,
  salonSettings,
  service,
} from "@sob/db";
import { eq, sql } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { issuePendingInvoices } from "./service";
import { recordHash } from "./verifactu";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let owner: Actor;
let f: Fixtures;
const call = (path: string, body?: unknown, method?: string, who: Actor = owner) =>
  json(t.app, path, method ?? (body ? "POST" : "GET"), body, who.cookie);
const SETTINGS = {
  enabled: true,
  legalName: "Peluquería Prueba SL",
  taxId: "12345678Z",
  address: "Calle Mayor 1, 28013 Madrid",
  simplifiedSeries: "T",
  fullSeries: "F",
  rectifyingSeries: "R",
  environment: "test",
};

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "fiscal_invoices" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  owner = await actor(t, "owner", "fiscal-owner@example.com");
});

async function enable() {
  const response = await call("/admin/fiscal/settings", SETTINGS, "PUT");
  expect(response.status).toBe(200);
  return (await response.json()) as FiscalSettings;
}
/** A settled receipt paid by card at the counter. */
async function sale(
  lines: { amount: number; qty?: number; taxBasisPoints?: number }[],
  clientId?: string,
  tipCents = 0,
) {
  const created = await call("/admin/commerce/checkouts", {
    tipCents,
    lines: lines.map((line, i) => ({
      kind: "custom",
      description: `Servicio ${i + 1}`,
      quantity: line.qty ?? 1,
      unitAmountCents: line.amount,
      taxBasisPoints: line.taxBasisPoints,
    })),
    ...(clientId ? { clientId } : {}),
    idempotencyKey: crypto.randomUUID(),
  });
  expect(created.status).toBe(201);
  const receipt = (await created.json()) as { id: string; totalCents: number };
  const paid = await call(`/admin/commerce/checkouts/${receipt.id}/payments`, {
    amountCents: receipt.totalCents,
    method: "external_card",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(paid.status).toBeLessThan(300);
  const [payment] = await t.db
    .select({ id: checkoutPayment.id })
    .from(checkoutPayment)
    .where(eq(checkoutPayment.checkoutId, receipt.id));
  return { id: receipt.id, totalCents: receipt.totalCents, paymentId: payment?.id as string };
}
async function refund(paymentId: string, amountCents: number) {
  const [row] = await t.db
    .insert(checkoutRefund)
    .values({
      paymentId,
      amountCents,
      status: "succeeded",
      reason: "Cliente insatisfecho",
      idempotencyKey: crypto.randomUUID(),
      requestHash: "test",
    })
    .returning();
  return row?.id as string;
}
async function invoices(checkoutId: string, who: Actor = owner, base = "/admin") {
  const response = await call(`${base}/fiscal/checkouts/${checkoutId}`, undefined, "GET", who);
  expect(response.status).toBe(200);
  return (await response.json()) as CheckoutInvoices;
}

test("settings need a valid issuer before invoicing is switched on", async () => {
  const initial = (await (await call("/admin/fiscal/settings")).json()) as FiscalSettings;
  expect(initial).toMatchObject({ enabled: false, submission: "off", canManage: true });
  const bad = await call("/admin/fiscal/settings", { ...SETTINGS, taxId: "12345678A" }, "PUT");
  expect(bad.status).toBe(400);
  const staff = await actor(t, "staff", "fiscal-staff@example.com");
  expect((await call("/admin/fiscal/settings", SETTINGS, "PUT", staff)).status).toBe(403);
  const saved = await enable();
  expect(saved).toMatchObject({ enabled: true, taxId: "12345678Z", invoicesIssued: 0 });
  expect(saved.enabledAt).toBeString();
});

test("receipts settled before invoicing was switched on are not invoiced", async () => {
  const before = await sale([{ amount: 2000 }]);
  await enable();
  // Receipts are stamped by the wall clock, so invoicing starts a moment after that sale.
  await t.db.update(fiscalSettings).set({ enabledAt: new Date(Date.now() + 1000) });
  const view = await invoices(before.id);
  expect(view).toMatchObject({ enabled: true, invoices: [], canIssueFull: false });
});

test("a settled receipt gets one simplified invoice in a gapless series and chain", async () => {
  await enable();
  const first = await sale([{ amount: 2100 }, { amount: 500, qty: 2 }]);
  const second = await sale([{ amount: 1000 }]);
  const view = await invoices(first.id);
  expect(view.invoices).toHaveLength(1);
  const [invoice] = view.invoices;
  expect(invoice).toMatchObject({
    kind: "F2",
    number: "T2026-000001",
    totalCents: 3100,
    previousHash: null,
    issuer: { taxId: "12345678Z" },
    recipient: null,
  });
  expect(invoice?.qrUrl).toContain("prewww2.aeat.es");
  expect(invoice?.qrUrl).toContain("nif=12345678Z");
  expect(view.canIssueFull).toBe(true);
  // Opening it again never issues a second one.
  expect((await invoices(first.id)).invoices).toHaveLength(1);
  const next = (await invoices(second.id)).invoices[0];
  expect(next?.number).toBe("T2026-000002");
  expect(next?.previousHash).toBe(invoice?.hash as string);
});

/** Checks out a booking for a haircut and a colour, both priced in EUR with VAT included. */
async function bookingSale() {
  const [booking] = await t.db
    .insert(appointment)
    .values({
      staffId: f.anaId,
      clientId: f.clientId,
      startsAt: new Date("2026-03-09T12:00:00Z"),
      endsAt: new Date("2026-03-09T14:00:00Z"),
    })
    .returning();
  if (!booking) throw new Error("Appointment insert failed");
  const line = { appointmentId: booking.id, bufferMinutes: 0, currency: "EUR" };
  await t.db.insert(appointmentService).values([
    {
      ...line,
      serviceId: f.haircutId,
      position: 0,
      name: "Haircut",
      durationMinutes: 45,
      priceCents: 12100,
    },
    {
      ...line,
      serviceId: f.colorId,
      position: 1,
      name: "Color",
      durationMinutes: 75,
      priceCents: 11000,
    },
  ]);
  const created = await call("/admin/commerce/checkouts", {
    appointmentId: booking.id,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const receipt = (await created.json()) as {
    id: string;
    totalCents: number;
    taxCents: number;
    lines: { serviceId: string; taxBasisPoints: number }[];
  };
  const paid = await call(`/admin/commerce/checkouts/${receipt.id}/payments`, {
    amountCents: receipt.totalCents,
    method: "external_card",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(paid.status).toBeLessThan(300);
  return receipt;
}

test("booked services carry their own VAT or the salon default, and the invoice declares it", async () => {
  await enable();
  await t.db.update(salonSettings).set({ defaultServiceTaxBasisPoints: 2100 });
  // The colour has a reduced rate of its own; the haircut uses the salon default of 21 %.
  await t.db.update(service).set({ taxBasisPoints: 1000 }).where(eq(service.id, f.colorId));
  const receipt = await bookingSale();
  expect(receipt.lines.map((l) => [l.serviceId, l.taxBasisPoints])).toEqual([
    [f.haircutId, 2100],
    [f.colorId, 1000],
  ]);
  expect(receipt.taxCents).toBe(2100 + 1000);
  const [invoice] = (await invoices(receipt.id)).invoices;
  expect(invoice?.totalCents).toBe(23100);
  expect(invoice?.breakdown).toEqual([
    { taxBasisPoints: 2100, baseCents: 10000, taxCents: 2100 },
    { taxBasisPoints: 1000, baseCents: 10000, taxCents: 1000 },
  ]);
});

test("the salon default service VAT applies to services without a rate", async () => {
  await enable();
  await t.db.update(salonSettings).set({ defaultServiceTaxBasisPoints: 1000 });
  const receipt = await bookingSale();
  expect(receipt.lines.map((l) => l.taxBasisPoints)).toEqual([1000, 1000]);
  const [invoice] = (await invoices(receipt.id)).invoices;
  expect(invoice?.breakdown).toEqual([{ taxBasisPoints: 1000, baseCents: 21000, taxCents: 2100 }]);
});

test("a full invoice replaces the simplified one, then refunds rectify the full one", async () => {
  await enable();
  const receipt = await sale([{ amount: 4000 }]);
  await invoices(receipt.id);
  const recipient = { name: "Ana López", taxId: "x1234567l", address: "Calle Sol 2, Sevilla" };
  const full = await call(`/admin/fiscal/checkouts/${receipt.id}/full`, recipient);
  expect(full.status).toBe(201);
  const view = (await full.json()) as CheckoutInvoices;
  expect(view.invoices.map((i) => [i.kind, i.number])).toEqual([
    ["F2", "T2026-000001"],
    ["F3", "F2026-000001"],
  ]);
  expect(view.invoices[0]?.replacedBy).toBe("F2026-000001");
  expect(view.invoices[1]?.corrects).toBe("T2026-000001");
  expect(view.invoices[1]?.recipient?.taxId).toBe("X1234567L");
  expect(view.canIssueFull).toBe(false);
  expect((await call(`/admin/fiscal/checkouts/${receipt.id}/full`, recipient)).status).toBe(409);

  await refund(receipt.paymentId, 1500);
  const after = await invoices(receipt.id);
  const rectifying = after.invoices[2];
  expect(rectifying).toMatchObject({
    kind: "R1",
    number: "R2026-000001",
    totalCents: -1500,
    corrects: "F2026-000001",
    recipient: { name: "Ana López" },
  });
});

test("refunds of a simplified invoice are rectified by differences and never exceed it", async () => {
  await enable();
  const receipt = await sale([{ amount: 3000 }]);
  await invoices(receipt.id);
  await refund(receipt.paymentId, 1000);
  await refund(receipt.paymentId, 1000);
  const view = await invoices(receipt.id);
  expect(view.invoices.map((i) => [i.kind, i.totalCents])).toEqual([
    ["F2", 3000],
    ["R5", -1000],
    ["R5", -1000],
  ]);
  // A refunded receipt no longer takes a full invoice.
  expect(view.canIssueFull).toBe(false);
});

test("receipts above the simplified limit wait for a full invoice", async () => {
  await enable();
  const receipt = await sale([{ amount: 350_000 }]);
  const view = await invoices(receipt.id);
  expect(view).toMatchObject({ pending: true, invoices: [], canIssueFull: true });
  const full = await call(`/admin/fiscal/checkouts/${receipt.id}/full`, {
    name: "Empresa Ejemplo SA",
    taxId: "12345678Z",
    address: "Gran Vía 1, Madrid",
  });
  expect(((await full.json()) as CheckoutInvoices).invoices[0]).toMatchObject({
    kind: "F1",
    number: "F2026-000001",
    totalCents: 350_000,
  });
});

test("the background pass issues what is missing and the register is a valid chain", async () => {
  await enable();
  const a = await sale([{ amount: 1200 }]);
  await sale([{ amount: 800 }]);
  await refund(a.paymentId, 200);
  // The refund waits for its receipt's invoice, so a second pass picks it up.
  expect(
    await issuePendingInvoices({ db: t.db, now: () => new Date("2026-03-02T12:00:00Z") }),
  ).toBe(2);
  expect(
    await issuePendingInvoices({ db: t.db, now: () => new Date("2026-03-02T12:00:00Z") }),
  ).toBe(1);
  const staff = await actor(t, "staff", "fiscal-staff-list@example.com");
  expect((await call("/admin/fiscal/invoices", undefined, "GET", staff)).status).toBe(403);
  const page = (await (await call("/admin/fiscal/invoices")).json()) as FiscalInvoicePage;
  expect(page.total).toBe(3);
  expect(page.chainValid).toBe(true);
  expect(page.invoices.map((i) => i.number)).toEqual([
    "R2026-000001",
    "T2026-000002",
    "T2026-000001",
  ]);
  const [last] = page.invoices;
  expect(last?.hash).toBe(
    recordHash({
      issuerTaxId: "12345678Z",
      number: last?.number as string,
      issueDate: last?.issueDate as string,
      kind: "R5",
      taxCents: last?.taxCents as number,
      totalCents: -200,
      previousHash: last?.previousHash as string,
      timestamp: last?.recordTimestamp as string,
    }),
  );
});

test("issued invoices cannot be changed or deleted", async () => {
  await enable();
  const receipt = await sale([{ amount: 1000 }]);
  const [invoice] = (await invoices(receipt.id)).invoices;
  const id = invoice?.id as string;
  // Drizzle queries are thenables, not promises: run them so `rejects` sees a real promise.
  await expect(
    (async () =>
      await t.db.update(fiscalInvoice).set({ totalCents: 1 }).where(eq(fiscalInvoice.id, id)))(),
  ).rejects.toThrow();
  await expect(
    (async () => await t.db.delete(fiscalInvoice).where(eq(fiscalInvoice.id, id)))(),
  ).rejects.toThrow();
  await t.db.update(fiscalInvoice).set({ aeatStatus: "accepted" }).where(eq(fiscalInvoice.id, id));
  const [count] = await t.db.select({ n: sql<number>`count(*)::int` }).from(fiscalInvoice);
  expect(count?.n).toBe(1);
});

test("clients see the invoices of their own receipts only", async () => {
  await enable();
  const ana = await actor(t, "client", "fiscal-ana@example.com");
  const luis = await actor(t, "client", "fiscal-luis@example.com");
  const receipt = await sale([{ amount: 1500 }], ana.clientId as string);
  const view = await invoices(receipt.id, ana, "/me");
  expect(view.invoices[0]?.number).toBe("T2026-000001");
  expect(view.canIssueFull).toBe(false);
  const other = await call(`/me/fiscal/checkouts/${receipt.id}`, undefined, "GET", luis);
  expect(other.status).toBe(404);
  expect((await call(`/admin/fiscal/checkouts/${receipt.id}`, undefined, "GET", ana)).status).toBe(
    403,
  );
});

test("two partial refunds exactly reverse the original VAT", async () => {
  await enable();
  const a = await sale([{ amount: 100, taxBasisPoints: 2100 }]);
  await invoices(a.id);
  await refund(a.paymentId, 50);
  await refund(a.paymentId, 50);
  await invoices(a.id);
  const rows = await t.db.select({ tax: fiscalInvoice.taxCents }).from(fiscalInvoice);
  expect(rows.reduce((n, r) => n + r.tax, 0)).toBe(0);
});
test("concurrent corrections cannot exceed the invoiced amount", async () => {
  await enable();
  const a = await sale([{ amount: 100 }], undefined, 10);
  expect(a.totalCents).toBe(110);
  await invoices(a.id);
  const id = await refund(a.paymentId, 55);
  await refund(a.paymentId, 55);
  await t.db
    .update(checkoutRefund)
    .set({ updatedAt: new Date("2031-01-01") })
    .where(eq(checkoutRefund.id, id));
  let jobs: Promise<unknown> | undefined;
  await t.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('fiscal-chain',0))`);
    jobs = Promise.all([
      invoices(a.id),
      issuePendingInvoices({ db: t.db, now: () => new Date("2026-03-02T12:00:00Z") }, 1),
    ]);
    for (let i = 0; i < 200; i++) {
      const waiting = await t.db.execute(
        sql`select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'`,
      );
      if (waiting.length >= 2) return;
      await Bun.sleep(10);
    }
    throw Error("missing lock");
  });
  await jobs;
  const rows = await t.db.select({ total: fiscalInvoice.totalCents }).from(fiscalInvoice);
  expect(rows.reduce((n, r) => n + r.total, 0)).toBe(0);
});
test("tip-only refunds leave room for later corrections in a batch of one", async () => {
  await enable();
  const a = await sale([{ amount: 100 }], undefined, 10);
  await invoices(a.id);
  await refund(a.paymentId, 100);
  await invoices(a.id);
  const extra = await refund(a.paymentId, 10);
  const b = await sale([{ amount: 200 }]);
  await invoices(b.id);
  await refund(b.paymentId, 50);
  await t.db
    .update(checkoutRefund)
    .set({ updatedAt: new Date("2025-01-01") })
    .where(eq(checkoutRefund.id, extra));
  const deps = { db: t.db, now: () => new Date("2026-03-02T12:00:00Z") };
  const first = await issuePendingInvoices(deps, 1),
    second = await issuePendingInvoices(deps, 1);
  expect(first + second).toBe(1);
});
