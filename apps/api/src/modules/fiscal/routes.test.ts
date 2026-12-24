import { supplierPre } from "./spfe";
import { submitPre } from "./spfe";
import { sendPending, receivePending } from "./exchange";
import { startFiscalInvoicing } from "./runtime";
import { summarize } from "./journal";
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
const b2bId = "aaaabbbb-cccc-4ddd-8eee-ffffabcdefab";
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

async function replacementInvoice() {
  await enable();
  const receipt = await sale([{ amount: 4000 }]);
  await invoices(receipt.id);
  const full = await call("/admin/fiscal/checkouts/" + receipt.id + "/full", {
    name: "Ana López",
    taxId: "X1234567L",
    address: "Calle Sol 2, 41001 Sevilla",
  });
  expect(full.status).toBe(201);
  return ((await full.json()) as CheckoutInvoices).invoices[1]!;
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
  const download = (i: number) => call(`/admin/fiscal/invoices/${after.invoices[i]?.id}/ubl`);
  expect((await download(0)).status).toBe(409);
  const fullXml = await (await download(1)).text();
  expect(fullXml).toContain("<cbc:ID>F2026-000001</cbc:ID>");
  expect(fullXml).toContain("X1234567L");
  expect(fullXml).toContain('<cbc:PayableAmount currencyID="EUR">0.00');
  const requestId = crypto.randomUUID();
  const sendPath = "/admin/fiscal/b2b/send/" + after.invoices[1]?.id;
  const sent = await call(sendPath, { requestId });
  expect(sent.status).toBe(200);
  const { reference } = (await sent.json()) as { reference: string };
  expect((await call(sendPath, { requestId })).status).toBe(200);
  const incoming = "/admin/fiscal/b2b/incoming";
  const accepted = {
    id: crypto.randomUUID(),
    date: "2026-03-02",
    body: { state: "accepted", reference },
  };
  expect((await call(incoming, accepted)).status).toBe(200);
  expect((await call(incoming, accepted)).status).toBe(200);
  expect(
    (
      await call(incoming, {
        ...accepted,
        id: crypto.randomUUID(),
        body: { state: "rejected", reason: "x", reference },
      })
    ).status,
  ).toBe(409);
  const received = {
    id: crypto.randomUUID(),
    date: "2026-03-02",
    body: {
      state: "invoice",
      xml: fullXml
        .replaceAll("12345678Z", "TEMP")
        .replaceAll("X1234567L", "12345678Z")
        .replaceAll("TEMP", "X1234567L"),
    },
  };
  const inbox = await call(incoming, received);
  expect(inbox.status).toBe(200);
  const inbound = ((await inbox.json()) as { reference: string }).reference;
  expect(
    (
      await call("/admin/fiscal/b2b/status", {
        ...accepted,
        id: crypto.randomUUID(),
        body: { state: "accepted", reference: inbound },
      })
    ).status,
  ).toBe(200);
  const payment = (amount: number, state: string) => ({
    ...accepted,
    id: crypto.randomUUID(),
    body: { reference, state, amount },
  });
  const partial = { ...payment(1500, "partial"), id: b2bId };
  let ackCount = 0;
  const poll = async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      expect(JSON.parse(String(init.body)).received).toBe(partial.id);
      ackCount++;
      return new Response(null, { status: 204 });
    }
    return Response.json([partial]);
  };
  for (let i = 0; i < 2; i++)
    await receivePending(t.db, "https://relay.example/inbox", "test", poll as typeof fetch);
  expect(ackCount).toBe(2);
  expect((await call(incoming, { ...partial, id: partial.id.toUpperCase() })).status).toBe(200);
  expect((await call(incoming, payment(2501, "paid"))).status).toBe(409);
  expect((await call(incoming, payment(2500, "paid"))).status).toBe(200);
  let calls = 0;
  const relay = async (_url: unknown, init?: RequestInit) => {
    calls++;
    return Response.json({ id: JSON.parse(String(init?.body)).id, receipt: "ok" });
  };
  for (let i = 0; i < 2; i++)
    await sendPending(t.db, "https://relay.example", "test", relay as typeof fetch);
  expect(calls).toBe(2);
  const creditXml = await (await download(2)).text();
  expect(creditXml).toContain("<CreditNote ");
  expect(creditXml).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">15.00');

  expect(rectifying).toMatchObject({
    kind: "R1",
    number: "R2026-000001",
    totalCents: -1500,
    corrects: "F2026-000001",
    recipient: { name: "Ana López" },
  });
});

test.each([false, true])(
  "restored B2B payments ignore JSON key order and check all fields (uppercase ID: %s)",
  async (uppercase) => {
    const invoice = await replacementInvoice();
    const sent = await call("/admin/fiscal/b2b/send/" + invoice.id, {
      requestId: crypto.randomUUID(),
    });
    expect(sent.status).toBe(200);
    const { reference } = (await sent.json()) as { reference: string };
    const id = b2bId;
    const date = "2026-03-02";
    const restored = JSON.stringify(
      {
        id: uppercase ? id.toUpperCase() : id,
        body: { state: "partial", amount: 1500, reference },
        date,
      },
      null,
      2,
    );
    await t.db.execute(sql`
      insert into fiscal_b2b(message_id,reference,direction,state,payload)
      values(${id}::uuid,${reference},'in','partial',${restored}::text::jsonb)
    `);
    const path = "/admin/fiscal/b2b/incoming";
    const body = { state: "partial", reference, amount: 1500 };
    const replay = { id, date, body };
    expect((await call(path, replay)).status).toBe(200);
    expect((await call(path, { ...replay, body: { ...body, amount: 1501 } })).status).toBe(409);
    expect((await call(path, { ...replay, date: "2026-03-03" })).status).toBe(409);
    expect((await call("/admin/fiscal/b2b/status", replay)).status).toBe(409);
    const paid = {
      id: crypto.randomUUID(),
      date,
      body: { state: "paid", reference, amount: 2500 },
    };
    expect((await call(path, paid)).status).toBe(200);
  },
);

test("B2B delivery and acknowledgements use one UUID for mixed-case requests", async () => {
  const invoice = await replacementInvoice();
  const id = b2bId;
  const path = "/admin/fiscal/b2b/send/" + invoice.id.toUpperCase();
  expect((await call(path, { requestId: id.toUpperCase() })).status).toBe(200);
  expect((await call(path, { requestId: id })).status).toBe(200);
  const delivered: string[] = [];
  const relay = async (_url: unknown, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body));
    delivered.push(payload.id);
    expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(id);
    return Response.json({ id: id.toUpperCase(), receipt: "received" });
  };
  const deliver = (key: string) =>
    sendPending(t.db, "https://relay.example", "test", relay as typeof fetch, key);
  await deliver(id.toUpperCase());
  expect(delivered).toEqual([id]);
  await deliver(id);
  expect(delivered).toEqual([id]);
  const messages = await (await call("/admin/fiscal/b2b/messages")).json();
  expect(messages).toMatchObject([{ message_id: id, payload: { id }, receipt: "received" }]);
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
  const receipt = await sale([{ amount: 40_001 }]);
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
    totalCents: 40_001,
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

test("delivery is opt-in, serialized and bound to the exact invoice", async () => {
  const { deliver, deliveryConfig } = await import("./delivery");
  await enable();
  const before = await sale([{ amount: 1210 }]);
  expect((await invoices(before.id)).invoices[0]?.aeatStatus).toBe("not_sent");
  const env = {
    NILEO_VERIFACTU: "test",
    NILEO_FISCAL_ISSUER: SETTINGS.taxId,
    NILEO_VENDOR_NIF: "B12345674",
    NILEO_VENDOR_NAME: "Productor & Co",
    NILEO_FISCAL_VERSION: "2027.1",
    NILEO_INSTALLATION: "test1",
    NILEO_AEAT_CERT: "fake.pem",
    NILEO_AEAT_KEY: "fake.key",
  };
  const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const config = deliveryConfig();
    if (!config) throw Error();
    const receipt = await sale([{ amount: 1210 }]);
    const inv = (await invoices(receipt.id)).invoices[0];
    if (!inv) throw Error();
    expect(inv.aeatStatus).toBe("pending");
    const ns =
      "https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/";
    const reply = `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><RespuestaRegFactuSistemaFacturacion xmlns="${ns}RespuestaSuministro.xsd" xmlns:i="${ns}SuministroInformacion.xsd"><CSV>ABC</CSV><TiempoEsperaEnvio>60</TiempoEsperaEnvio><EstadoEnvio>Correcto</EstadoEnvio><RespuestaLinea><IDFactura><i:IDEmisorFactura>${SETTINGS.taxId}</i:IDEmisorFactura><i:NumSerieFactura>${inv.number}</i:NumSerieFactura><i:FechaExpedicionFactura>${inv.issueDate.split("-").reverse().join("-")}</i:FechaExpedicionFactura></IDFactura><Operacion><i:TipoOperacion>Alta</i:TipoOperacion></Operacion><EstadoRegistro>Correcto</EstadoRegistro></RespuestaLinea></RespuestaRegFactuSistemaFacturacion></s:Body></s:Envelope>`;
    const { parseReply } = await import("./delivery");
    const ref = { issuerTaxId: SETTINGS.taxId, fullNumber: inv.number, issueDate: inv.issueDate };
    expect(
      parseReply(reply.replace("<EstadoRegistro>Correcto", "<EstadoRegistro>Incorrecto"), ref)
        .accepted,
    ).toBe(false);
    expect(() => parseReply(reply.replace("<CSV>ABC</CSV>", ""), ref)).toThrow();
    await expect(
      deliver(t.db, config, async () => reply.replace(inv.number, "other")),
    ).rejects.toThrow("Unrelated");
    let calls = 0;
    const send = async (_: typeof config, body: string) => {
      calls++;
      expect(body).toContain("Productor &amp; Co");
      expect(body).toContain(inv.number);
      return reply;
    };
    await deliver(t.db, config, send);
    expect(calls).toBe(0);
    await t.db.execute(sql`update fiscal_delivery set next_attempt=now()`);
    await Promise.all([deliver(t.db, config, send), deliver(t.db, config, send)]);
    expect(calls).toBe(1);
    const path = "/admin/fiscal/invoices/" + inv.id + "/record";
    const staff = await actor(t, "staff", "no-record@example.com");
    expect((await call(path, undefined, "GET", staff)).status).toBe(403);
    const response = await call(path);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject({
      number: inv.number,
      status: "accepted",
      response: reply,
      hash: inv.hash,
    });
    const second = await sale([{ amount: 40000 }]);
    expect((await invoices(second.id)).invoices[0]?.kind).toBe("F2");
    await deliver(t.db, config, send);
    expect(calls).toBe(1);
    expect((await invoices(receipt.id)).invoices[0]?.aeatStatus).toBe("accepted");
    expect((await invoices(before.id)).invoices[0]?.aeatStatus).toBe("not_sent");
    const action = "/admin/fiscal/invoices/" + inv.id + "/actions";
    const cancel = {
      requestId: crypto.randomUUID(),
      number: inv.number,
      operation: "cancel",
      reason: "Duplicado de prueba",
    };
    expect((await call(action, cancel, "POST", staff)).status).toBe(403);
    const accepted = await call(action, cancel);
    expect(accepted.status).toBe(202);
    expect(await (await call(action, cancel)).json()).toEqual(await accepted.json());
    const next = (await invoices(second.id)).invoices[0]!;
    const release = () => t.db.execute(sql`update fiscal_delivery set next_attempt=now()`);
    await release();
    const response2 = reply.replace(inv.number, next.number);
    await deliver(t.db, config, async () =>
      response2
        .replace("<EstadoRegistro>Correcto", "<EstadoRegistro>Incorrecto")
        .replace("<EstadoEnvio>Correcto", "<EstadoEnvio>Incorrecto"),
    );
    await release();
    await deliver(t.db, config, async (_, body) => {
      expect(body).toContain("<sum1:RegistroAnulacion>");
      return reply.replace(">Alta<", ">Anulacion<");
    });
    expect((await invoices(receipt.id)).invoices[0]?.aeatStatus).toBe("cancelled");
    const fix = {
      operation: "correct",
      requestId: crypto.randomUUID(),
      number: next.number,
      description: "Corte & peinado",
      reason: "Descripción incompleta",
    };
    expect((await call("/admin/fiscal/invoices/" + next.id + "/actions", fix)).status).toBe(202);
    await release();
    await deliver(t.db, config, async (_, body) => {
      expect(body).toContain("<sum1:RechazoPrevio>S");
      expect(body).toContain("Corte &amp; peinado");
      return response2;
    });
    expect((await invoices(second.id)).invoices[0]?.aeatStatus).toBe("accepted");
    await invoices((await sale([{ amount: 1200 }])).id);
    expect(await (await call("/admin/fiscal/invoices")).json()).toMatchObject({ chainValid: true });
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("local signed records and events are atomic and never queued", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(tmpdir() + "/nileo-fiscal-");
  const env = {
    NILEO_LOCAL_SIGNING: "true",
    NILEO_VERIFACTU: "off",
    NILEO_FISCAL_ISSUER: SETTINGS.taxId,
    NILEO_VENDOR_NIF: "B12345674",
    NILEO_VENDOR_NAME: "Productor & Co",
    NILEO_FISCAL_VERSION: "2027.1",
    NILEO_INSTALLATION: "test1",
    NILEO_AEAT_CERT: dir + "/cert",
    NILEO_AEAT_KEY: dir + "/key",
  };
  const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  try {
    const pair = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=Nileo Pruebas",
      "-days",
      "1",
      "-keyout",
      env.NILEO_AEAT_KEY,
      "-out",
      env.NILEO_AEAT_CERT,
    ]);
    expect(pair.exitCode).toBe(0);
    Object.assign(process.env, env);
    await enable();
    const receipt = await sale([{ amount: 1210 }]);
    const inv = (await invoices(receipt.id)).invoices[0]!;
    const record = (await (await call("/admin/fiscal/invoices/" + inv.id + "/record")).json()) as {
      signedRecord: string;
      status: string;
    };
    expect(record.status).toBe("not_sent");
    expect(record.signedRecord).toContain("SignedProperties");
    expect(record.signedRecord).toContain(inv.hash);
    const events = (await (await call("/admin/fiscal/journal")).json()) as {
      events: { hash: string; previousHash: string; document: string }[];
    };
    expect(events.events.length).toBe(3);
    expect(events.events[2]?.document).toContain(inv.id + " record");
    const now = new Date();
    const summary = (at: Date, force = false) => t.db.transaction((tx) => summarize(tx, at, force));
    await startFiscalInvoicing(t.db).stop();
    const later = new Date(now.getTime() + 6 * 3600000);
    await Promise.all([summary(later), summary(later)]);
    const summaries = await t.db.execute(
      sql`SELECT document FROM fiscal_journal WHERE event='summary' ORDER BY position`,
    );
    expect((await call("/admin/fiscal/journal/restored", {})).status).toBe(200);
    expect(await (await call("/admin/fiscal/journal/audit", {})).json()).toMatchObject({
      invoicesValid: true,
      eventsValid: true,
    });
    if (process.env.FISCAL_TEST_OUT) {
      const out = process.env.FISCAL_TEST_OUT;
      await Bun.write(out + "/cert", Bun.file(dir + "/cert"));
      for (const row of await t.db.execute(sql`select position,document from fiscal_journal`))
        await Bun.write(out + "/" + row.position + ".xml", String(row.document));
    }
    expect(summaries).toHaveLength(2);
    expect(summaries[0]?.document).toContain("<sf:TipoEvento>02</sf:TipoEvento>");
    expect(summaries[0]?.document).toContain("<sf:SumaImporteTotalAlta>12.10");
    expect(events.events[1]?.previousHash).toBe(events.events[0]?.hash);
    expect(events.events[1]?.document).toContain("SignedProperties");
    expect(await t.db.execute(sql`SELECT * FROM fiscal_delivery`)).toHaveLength(0);
    await expect(t.db.execute(sql`DELETE FROM fiscal_journal`)).rejects.toThrow();
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("the producer declaration is available only for the configured file digest", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { createHash } = await import("node:crypto");
  const dir = await mkdtemp(tmpdir() + "/nileo-pdf-");
  const data = "%PDF-1.7\nSynthetic fixture";
  const env = {
    NILEO_DECLARATION_PDF: dir + "/declaration.pdf",
    NILEO_FISCAL_VERSION: "2027.1",
    NILEO_DECLARATION_SHA256: createHash("sha256").update(data).digest("hex"),
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, env);
    await writeFile(env.NILEO_DECLARATION_PDF, data);
    const path = "/admin/fiscal/declaration";
    expect(await (await call(path)).text()).toBe(data);
    await writeFile(env.NILEO_DECLARATION_PDF, data + "changed");
    expect((await call(path)).status).toBe(404);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("SPFE PRE validates a Nileo replacement before one submission and isolates the receipt", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const dir = await mkdtemp((await import("node:os")).tmpdir() + "/nileo-pre-");
  const env = {
    NILEO_SPFE: "pre",
    NILEO_SPFE_NIF: SETTINGS.taxId,
    NILEO_SPFE_CERT: dir + "/cert",
    NILEO_SPFE_KEY: dir + "/key",
  };
  const saved = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  try {
    expect(
      Bun.spawnSync([
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=PRE",
        "-days",
        "1",
        "-keyout",
        env.NILEO_SPFE_KEY,
        "-out",
        env.NILEO_SPFE_CERT,
      ]).exitCode,
    ).toBe(0);
    const invoice = await replacementInvoice();
    const requestId = b2bId;
    expect((await call("/admin/fiscal/b2b/send/" + invoice.id, { requestId })).status).toBe(200);
    expect((await call("/admin/fiscal/b2b/spfe/" + requestId + "/submit", {})).status).toBe(409);
    Object.assign(process.env, env);
    const ack = `<DocumentStatus xmlns="urn:oasis:names:specification:ubl:schema:xsd:DocumentStatus-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"><cbc:ID>PRE-1</cbc:ID><cac:DocumentResponse><cac:Response><cbc:ResponseCode>200</cbc:ResponseCode></cac:Response><cac:DocumentReference><cbc:ID>${invoice.number}</cbc:ID><cbc:IssueDate>${invoice.issueDate}</cbc:IssueDate><cbc:DocumentStatusCode>200</cbc:DocumentStatusCode><cbc:DocumentDescription>Ok</cbc:DocumentDescription><cac:IssuerParty><cac:PartyTaxScheme><cbc:CompanyID>${SETTINGS.taxId}</cbc:CompanyID></cac:PartyTaxScheme></cac:IssuerParty></cac:DocumentReference></cac:DocumentResponse></DocumentStatus>`;
    const actions: string[] = [];
    const send = async (_config: unknown, action: string, doc: string) => {
      actions.push(action);
      expect(doc).toContain("urn:aeat.es:spfe");
      return [ack];
    };
    await expect(
      submitPre(t.db, requestId, false, async () => [ack.replace(invoice.number, "OTHER")]),
    ).rejects.toThrow();
    expect(await submitPre(t.db, requestId.toUpperCase(), false, send)).toMatchObject({
      stage: "submission",
      accepted: true,
    });
    expect(actions).toEqual(["VALIDATEINVOICE", "SUBMITINVOICE"]);
    const attempts = await call("/admin/fiscal/b2b/spfe/" + requestId.toUpperCase());
    expect(await attempts.json()).toMatchObject([{ message_id: requestId, state: "accepted" }]);
    const settled = await supplierPre(
      t.db,
      requestId.toUpperCase(),
      { code: "SETTLEMENT", effective: invoice.issueDate, due: invoice.issueDate },
      new Date("2026-12-31T12:00:00Z"),
      async (_config, action, doc) => {
        expect(action).toBe("ACCOUNTINGSUPPLIERPARTYACTION");
        expect(doc).toContain(">SETTLEMENT<");
        return [ack];
      },
    );
    expect(settled.accepted).toBe(true);
    await expect(
      supplierPre(
        t.db,
        requestId,
        { code: "CANCELINVOICE", effective: invoice.issueDate, reason: "Error" },
        new Date("2026-12-31T12:00:00Z"),
        async () => {
          throw Error("timeout");
        },
      ),
    ).rejects.toThrow("Unconfirmed");
    expect(
      await t.db.execute(
        sql`select id from fiscal_spfe_pre where message_id=${requestId} and state='unknown'`,
      ),
    ).toHaveLength(1);
    await expect(submitPre(t.db, requestId, false, send)).rejects.toThrow("Existing SPFE");
    expect(actions.filter((a) => a === "SUBMITINVOICE")).toHaveLength(1);
    expect(
      await t.db.execute(sql`select * from fiscal_b2b_receipt where message_id=${requestId}`),
    ).toHaveLength(0);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner imports PKCS12 and a bad password preserves the active certificate", async () => {
  const { mkdtemp, rm, stat } = await import("node:fs/promises");
  const dir = await mkdtemp((await import("node:os")).tmpdir() + "/nileo-cert-");
  const keyDir = await mkdtemp((await import("node:os")).tmpdir() + "/nileo-master-");
  const savedKey = process.env.NILEO_CERTIFICATE_KEY_DIR;
  const savedFile = process.env.NILEO_CERTIFICATE_KEY_FILE;
  delete process.env.NILEO_CERTIFICATE_KEY_FILE;
  process.env.NILEO_CERTIFICATE_KEY_DIR = keyDir;
  const saved = process.env.NILEO_CERTIFICATE_DIR;
  process.env.NILEO_CERTIFICATE_DIR = dir;
  try {
    const endpoint = "/admin/fiscal/certificate";
    const transfer = endpoint + "/transfer";
    const otherOwner = await actor(t, "owner", "other-fiscal@example.com");
    const start = await call(transfer, {});
    expect(start.status).toBe(200);
    const { ticket, seconds } = (await start.json()) as { ticket: string; seconds: number };
    expect(seconds).toBe(300);
    expect((await call(transfer, { ticket }, "POST", otherOwner)).status).toBe(410);
    const attempts = await Promise.all([call(transfer, { ticket }), call(transfer, { ticket })]);
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 410]);
    const stale = (await (await call(transfer, {})).json()) as { ticket: string };
    const staff = await actor(t, "staff", "staff-cert@example.com");
    expect((await call(transfer, {}, "POST", staff)).status).toBe(403);
    expect((await call(endpoint, {}, "POST", staff)).status).toBe(403);
    expect(
      Bun.spawnSync([
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=test",
        "-addext",
        "basicConstraints=CA:FALSE",
        "-keyout",
        dir + "/key",
        "-out",
        dir + "/crt",
      ]).exitCode,
    ).toBe(0);
    const exportArchive = (options: string[]) =>
      Bun.spawnSync([
        "openssl",
        "pkcs12",
        ...options,
        "-export",
        "-inkey",
        dir + "/key",
        "-in",
        dir + "/crt",
        "-passout",
        "pass:sample",
      ]);
    const pfx = exportArchive([]);
    expect(pfx.exitCode).toBe(0);
    const bundle = pfx.stdout.toString("base64");
    const res = await call(endpoint, { bundle, password: "sample", expected: null });
    expect(res.status).toBe(200);
    expect((await call(transfer, { ticket: stale.ticket })).status).toBe(410);
    const current = (await res.json()) as { fingerprint: string };
    const mac = exportArchive([
      "-legacy",
      "-certpbe",
      "PBE-SHA1-RC2-40",
      "-keypbe",
      "PBE-SHA1-3DES",
      "-macalg",
      "sha1",
    ]);
    expect(mac.exitCode).toBe(0);
    const macBundle = mac.stdout.toString("base64");
    expect(
      (
        await call(endpoint, {
          bundle: macBundle,
          password: "wrong",
          expected: current.fingerprint,
        })
      ).ok,
    ).toBe(false);
    const imported = await call(endpoint, {
      bundle: macBundle,
      password: "sample",
      expected: current.fingerprint,
    });
    expect(imported.status).toBe(200);
    expect(await imported.json()).toEqual(current);
    expect(current.fingerprint).toHaveLength(95);
    expect(await (await call("/admin/fiscal/settings")).json()).toMatchObject({
      certificate: current,
      certificateExternal: false,
    });
    expect((await call(endpoint, { bundle, password: "sample", expected: null })).ok).toBe(false);
    expect((await stat(dir + "/active.enc")).mode & 0o777).toBe(0o600);
    expect(
      (await call(endpoint, { bundle, password: "incorrect", expected: current.fingerprint })).ok,
    ).toBe(false);
    expect(await (await call(endpoint)).json()).toMatchObject({ current });
    const { signFiscalXml } = await import("./signature");
    expect(
      await signFiscalXml("<Test/>", { cert: dir + "/active.enc", key: dir + "/active.enc" }),
    ).toContain("SignedProperties");
    const { readFile, writeFile, rename } = await import("node:fs/promises");
    const { readManaged, managedPath, migrateCertificate, credentials } = await import("./vault");
    const encrypted = await readFile(managedPath());
    expect(encrypted.includes("PRIVATE KEY")).toBe(false);
    expect(encrypted.includes("CERTIFICATE")).toBe(false);
    const tls = await credentials({ cert: managedPath(), key: managedPath() });
    expect(tls.cert.includes("PRIVATE KEY")).toBe(false);
    const master = keyDir + "/master.key";
    expect((await stat(master)).mode & 0o777).toBe(0o600);
    await rename(master, master + ".saved");
    await expect(readManaged()).rejects.toThrow();
    await writeFile(master, Buffer.alloc(32), { mode: 0o600 });
    await expect(readManaged()).rejects.toThrow();
    await rename(master + ".saved", master);
    const corrupt = Buffer.from(encrypted);
    corrupt[45] = corrupt[45]! ^ 1;
    await writeFile(managedPath(), corrupt);
    await expect(readManaged()).rejects.toThrow();
    await rm(managedPath());
    await writeFile(dir + "/active.pem", Buffer.concat([tls.cert, tls.key]), { mode: 0o600 });
    await migrateCertificate();
    await migrateCertificate();
    expect(await Bun.file(dir + "/active.pem").exists()).toBe(false);
    expect(await (await call(endpoint)).json()).toMatchObject({ current });
  } finally {
    if (savedKey === undefined) delete process.env.NILEO_CERTIFICATE_KEY_DIR;
    else process.env.NILEO_CERTIFICATE_KEY_DIR = savedKey;
    if (savedFile !== undefined) process.env.NILEO_CERTIFICATE_KEY_FILE = savedFile;
    await rm(keyDir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.NILEO_CERTIFICATE_DIR;
    else process.env.NILEO_CERTIFICATE_DIR = saved;
    await rm(dir, { recursive: true, force: true });
  }
});
