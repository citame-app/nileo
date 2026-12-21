import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  booksyContextReviewSchema,
  calendarResponseSchema,
  checkoutListSchema,
  checkoutSchema,
  importedSettlementResponseSchema,
  syncPullResponseSchema,
  unpaidAppointmentsSchema,
} from "@sob/contracts";
import {
  appointment,
  appointmentContext,
  appointmentService,
  auditLog,
  checkoutPayment,
  checkoutRefund,
  checkout as checkoutTable,
  clientProfile,
  salonSettings,
  service,
  serviceAddon,
  staffProfile,
} from "@sob/db";
import { eq, inArray, sql } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { redsysSignature } from "../../payments/redsys";
import { collectImportedBillingReview } from "../booksy-transfer/billing-review";

const bankSecret = "sq7HjrUOBfKmC576ILgskD5srU870gJ7"; // Official public test fixture.
let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let staff: Actor;
let client: Actor;
let other: Actor;
let appointmentId: string;
const call = (who: Actor | null, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who?.cookie);
const checkout = async (who = owner, extra: Record<string, unknown> = {}) => {
  const res = await call(
    who,
    who.clientId !== null ? "/me/checkouts" : "/admin/commerce/checkouts",
    "POST",
    { appointmentId, idempotencyKey: crypto.randomUUID(), ...extra },
  );
  expect(res.status, await res.clone().text()).toBe(201);
  return checkoutSchema.parse(await res.json());
};
const pay = (
  id: string,
  method: string,
  amountCents: number,
  idempotencyKey = crypto.randomUUID(),
  who = owner,
) =>
  call(
    who,
    `${who.clientId !== null ? "/me" : "/admin/commerce"}/checkouts/${id}/payments`,
    "POST",
    { method, amountCents, idempotencyKey },
  );
const notify = (order: string, extra: Record<string, string> = {}, tamper = false) => {
  const encoded = Buffer.from(
    JSON.stringify({
      Ds_Order: order,
      Ds_Amount: "10000",
      Ds_Currency: "978",
      Ds_MerchantCode: "999008881",
      Ds_Terminal: "1",
      Ds_Response: "0000",
      Ds_TransactionType: "0",
      ...extra,
    }),
  ).toString("base64url");
  return t.app.request("/payments/redsys/notify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      Ds_MerchantParameters: encoded,
      Ds_SignatureVersion: "HMAC_SHA512_V2",
      Ds_Signature: tamper ? "A".repeat(86) : redsysSignature(bankSecret, order, encoded),
    }),
  });
};
beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "commerce",
    env: {
      PAYMENT_PROVIDER: "redsys",
      REDSYS_MERCHANT_CODE: "999008881",
      REDSYS_TERMINAL: "001",
      REDSYS_SECRET_KEY: bankSecret,
      REDSYS_ENVIRONMENT: "test",
      REDSYS_BIZUM_ENABLED: "true",
    },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  [owner, staff, client, other] = await Promise.all([
    actor(t, "owner", "owner@commerce.test"),
    actor(t, "staff", "staff@commerce.test", { staffProfileId: f.anaId }),
    actor(t, "client", "client@commerce.test"),
    actor(t, "client", "other@commerce.test"),
  ]);
  const principal = client;
  if (!principal.clientId) throw new Error("Client profile missing");
  const [row] = await t.db
    .insert(appointment)
    .values({
      staffId: f.anaId,
      clientId: principal.clientId,
      startsAt: new Date("2026-03-09T12:00:00Z"),
      endsAt: new Date("2026-03-09T13:00:00Z"),
    })
    .returning();
  if (!row) throw new Error("Appointment insert failed");
  appointmentId = row.id;
  await t.db.insert(appointmentService).values({
    appointmentId,
    serviceId: f.haircutId,
    position: 0,
    name: "Haircut",
    durationMinutes: 45,
    bufferMinutes: 15,
    priceCents: 10000,
    currency: "EUR",
  });
});

test("a Booksy invoice on an existing checkout freezes further collections without rewriting payments", async () => {
  const sale = await checkout();
  expect((await pay(sale.id, "external_card", 1000)).status).toBe(201);
  await t.db.insert(appointmentContext).values({
    appointmentId,
    servicePosition: 0,
    source: "booksy",
    sourceRef: "source-line-invoice",
    invoiced: true,
  });
  const blocked = await pay(sale.id, "external_card", 9000);
  expect(blocked.status).toBe(409);
  const existing = checkoutSchema.parse(
    await (await call(owner, `/admin/commerce/checkouts/${sale.id}`)).json(),
  );
  expect(existing.paidCents).toBe(1000);
  expect(
    (
      await call(
        owner,
        `/admin/commerce/appointments/${appointmentId}/imported-settlement`,
        "PUT",
        {
          appointmentVersion: 1,
          amountCents: 10000,
          reference: "Original external receipt",
        },
      )
    ).status,
  ).toBe(409);
  const unpaid = await call(
    owner,
    "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z",
  );
  expect(await unpaid.json()).toMatchObject({
    appointments: [],
    billingReview: [{ id: appointmentId, reasons: ["invoiced_in_booksy"] }],
  });
});

test("a Booksy charge indicator prevents a duplicate appointment checkout", async () => {
  await t.db.insert(appointmentContext).values({
    appointmentId,
    servicePosition: 0,
    source: "booksy",
    sourceRef: "source-line-paid",
    paid: true,
    invoiced: true,
    internalNote: "Private billing note",
  });
  const result = await call(owner, "/admin/commerce/checkouts", "POST", {
    appointmentId,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(result.status).toBe(409);
  const review = await call(
    owner,
    "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z",
  );
  const body = await review.json();
  expect(body).toMatchObject({
    appointments: [],
    billingReview: [{ id: appointmentId, reasons: ["paid_in_booksy", "invoiced_in_booksy"] }],
  });
  expect(JSON.stringify(body)).not.toContain("Private billing note");
});

test("the private import report agrees with checkout holds and omits reconciled payments", async () => {
  await t.db
    .update(appointment)
    .set({
      startsAt: new Date("2026-03-09T23:30:00Z"),
      endsAt: new Date("2026-03-10T00:30:00Z"),
    })
    .where(eq(appointment.id, appointmentId));
  await t.db.insert(appointmentContext).values({
    appointmentId,
    servicePosition: 0,
    source: "booksy",
    sourceRef: "synthetic-private-source",
    paid: null,
    internalNote: "Private billing note",
  });
  const source = {
    appointmentId,
    sourceBookingRef: "source-visit",
    sourceLineRef: "source-service",
  };
  const read = () => collectImportedBillingReview(t.db, [source], "Europe/Madrid");
  const desk =
    "/admin/commerce/unpaid?from=2026-03-09T23:00:00Z&to=2026-03-10T23:00:00Z&booksyPaymentReview=1";
  const readDesk = async () =>
    unpaidAppointmentsSchema.parse(await (await call(owner, desk)).json());
  const report = await read();
  expect(report).toEqual({
    pendingAppointments: 1,
    pendingByDate: [{ date: "2026-03-10", appointments: 1 }],
    rows: [
      {
        ...source,
        calendarDate: "2026-03-10",
        calendarPath: `/admin/calendar?date=2026-03-10&view=day&appointment=${appointmentId}`,
        reasons: ["unknown_booksy_payment"],
      },
    ],
  });
  expect((await readDesk()).billingReview).toMatchObject([
    { id: appointmentId, reasons: report.rows[0]?.reasons },
  ]);
  expect(JSON.stringify(report)).not.toContain("Private billing note");
  const confirmed = await call(
    owner,
    `/admin/commerce/appointments/${appointmentId}/imported-unpaid`,
    "PUT",
    {
      appointmentVersion: 1,
      reference: "Synthetic payment evidence",
    },
  );
  expect(confirmed.status, await confirmed.clone().text()).toBe(200);
  expect(await read()).toEqual({ pendingAppointments: 0, pendingByDate: [], rows: [] });
  expect((await readDesk()).billingReview).toBeUndefined();
});

test("an undocumented Booksy payment is held until the owner records evidence of no prior charge", async () => {
  await t.db.insert(appointmentContext).values({
    appointmentId,
    servicePosition: 0,
    source: "booksy",
    sourceRef: "source-line-undocumented",
    paid: null,
  });
  const range = "from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  const currentRange = `${range}&booksyPaymentReview=1`;
  const calendarPath = "/appointments/calendar";
  const unpaidPath = "/admin/commerce/unpaid";
  const reviewPath = `/admin/commerce/appointments/${appointmentId}/imported-unpaid`;
  const input = { appointmentVersion: 1, reference: "Private external ledger review" };
  const checkoutPath = "/admin/commerce/checkouts";
  const attemptedSale = { appointmentId, idempotencyKey: crypto.randomUUID() };

  expect(await (await call(owner, `${calendarPath}?${currentRange}`)).json()).toMatchObject({
    appointments: [{ billingReviewReasons: ["unknown_booksy_payment"] }],
  });
  expect(await (await call(owner, `${unpaidPath}?${currentRange}`)).json()).toMatchObject({
    appointments: [],
    billingReview: [{ id: appointmentId, reasons: ["unknown_booksy_payment"] }],
  });
  expect(await (await call(owner, `${unpaidPath}?${range}`)).json()).toMatchObject({
    appointments: [],
    billingReview: [{ id: appointmentId, reasons: ["unknown_amount"] }],
  });
  const pull = async (query: string) =>
    syncPullResponseSchema.parse(await (await call(owner, `/sync/pull?${query}`)).json());
  const synced = (await pull("since=0&booksyPaymentReview=1")).changes.find(
    (c) => c.id === appointmentId,
  );
  if (!synced) throw new Error("Missing imported appointment in the replica");
  expect(synced.data).toMatchObject({ billingReviewReasons: ["unknown_booksy_payment"] });
  expect((await pull("since=0")).changes.find((c) => c.id === appointmentId)?.data).toMatchObject({
    billingReviewReasons: ["unknown_amount"],
  });
  expect((await call(owner, checkoutPath, "POST", attemptedSale)).status).toBe(409);
  expect((await call(staff, reviewPath, "PUT", input)).status).toBe(403);
  expect((await call(owner, reviewPath, "PUT", { ...input, appointmentVersion: 2 })).status).toBe(
    409,
  );
  const responses = await Promise.all([
    call(owner, reviewPath, "PUT", input),
    call(owner, reviewPath, "PUT", input),
  ]);
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ appointmentVersion: 2 });
  }
  expect(
    (await call(owner, reviewPath, "PUT", { ...input, reference: "Different records" })).status,
  ).toBe(409);
  const updated = await pull(`since=${synced.seq}&booksyPaymentReview=1`);
  const updatedBooking = updated.changes.find((c) => c.id === appointmentId);
  expect(updatedBooking?.data).toMatchObject({
    version: 2,
    importedFromBooksy: true,
    booksyUnpaidConfirmed: true,
  });
  expect(updatedBooking?.data).not.toHaveProperty("billingReviewReasons");
  expect(JSON.stringify(updated)).not.toContain(input.reference);
  expect(await (await call(owner, `${unpaidPath}?${currentRange}`)).json()).toMatchObject({
    appointments: [{ id: appointmentId }],
  });
  expect(await t.db.select().from(appointmentContext)).toMatchObject([{ paid: null }]);
  expect(await t.db.select().from(checkoutTable)).toHaveLength(0);
  expect(await t.db.select().from(checkoutPayment)).toHaveLength(0);

  await t.db
    .update(appointmentContext)
    .set({ internalNote: "Changed note", version: 2 })
    .where(eq(appointmentContext.appointmentId, appointmentId));
  const updatedCalendar = calendarResponseSchema.parse(
    await (await call(owner, `${calendarPath}?${currentRange}`)).json(),
  );
  expect(updatedCalendar.appointments[0]).toMatchObject({ importedFromBooksy: true });
  expect(updatedCalendar.appointments[0]).not.toHaveProperty("billingReviewReasons");
  await t.db
    .update(appointmentContext)
    .set({ paid: true, version: 3 })
    .where(eq(appointmentContext.appointmentId, appointmentId));
  expect((await call(owner, checkoutPath, "POST", attemptedSale)).status).toBe(409);
  expect((await call(owner, reviewPath, "PUT", { ...input, appointmentVersion: 2 })).status).toBe(
    409,
  );
  await t.db
    .update(appointmentContext)
    .set({ paid: null, version: 4 })
    .where(eq(appointmentContext.appointmentId, appointmentId));
  expect((await call(owner, checkoutPath, "POST", attemptedSale)).status).toBe(409);
});

test.each(["unchanged", "null to false", "unmarked flag change", "no prior review"] as const)(
  "new Booksy evidence freezes an appointment until the owner reconciles it (%s)",
  async (kind) => {
    const knownNegative = kind === "no prior review";
    const unchanged = kind === "unchanged";
    const currentVersion = knownNegative ? 1 : 2;
    await t.db.insert(appointmentContext).values({
      appointmentId,
      servicePosition: 0,
      source: "booksy",
      sourceRef: "source-line-full-evidence",
      paid: unchanged || knownNegative ? false : null,
      invoiced: knownNegative ? false : null,
      sourcePaymentUnverified: unchanged,
    });
    const path = `/admin/commerce/appointments/${appointmentId}/imported-settlement`;
    const unpaid = `/admin/commerce/appointments/${appointmentId}/imported-unpaid`;
    if (!knownNegative) {
      const before = await call(owner, "/admin/commerce/checkouts", "POST", {
        appointmentId,
        idempotencyKey: crypto.randomUUID(),
      });
      expect(before.status).toBe(409);
      expect(
        (
          await call(owner, unpaid, "PUT", {
            appointmentVersion: 1,
            reference: "Prior inspection of the source records",
          })
        ).status,
      ).toBe(200);
      const current = await call(owner, `/appointments/${appointmentId}/calendar-entry`);
      expect(await current.json()).toMatchObject({ booksyUnpaidConfirmed: true });
    }
    const context = {
      rows: [
        {
          appointmentId,
          appointmentVersion: currentVersion,
          contextVersion: 1,
          servicePosition: 0,
          sourceRef: "source-line-full-evidence",
          requestedStaffId: null,
          internalNote: null,
          customerComment: null,
          invoiced: unchanged ? null : false,
          paid: false,
          paymentEvidenceChanged: kind === "unmarked flag change" ? undefined : true,
        },
      ],
    };
    const preview = await call(owner, "/appointments/booksy-context/preview", "POST", context);
    expect(preview.status, await preview.clone().text()).toBe(200);
    const plan = booksyContextReviewSchema.parse(await preview.json());
    expect(plan.paymentReviewsReopened).toBe(knownNegative ? undefined : 1);
    expect(plan.items[0]?.action).toBe("update");
    const payload = { input: context, reviewHash: plan.reviewHash };
    const apply = () => call(owner, "/appointments/booksy-context/import", "POST", payload);
    expect((await apply()).status).toBe(200);
    const retried = booksyContextReviewSchema.parse(await (await apply()).json());
    expect(retried.paymentReviewsReopened).toBeUndefined();
    expect(retried.items[0]?.action).toBe("unchanged");
    const blocked = await call(owner, "/admin/commerce/checkouts", "POST", {
      appointmentId,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(blocked.status).toBe(409);
    const restored = syncPullResponseSchema
      .parse(await (await call(owner, "/sync/pull?since=0&booksyPaymentReview=1")).json())
      .changes.find(({ id }) => id === appointmentId)?.data;
    expect(restored).toMatchObject({
      version: currentVersion + 1,
      billingReviewReasons: ["unknown_booksy_payment"],
    });
    expect(restored).not.toHaveProperty("booksyUnpaidConfirmed");
    expect(await t.db.select().from(appointmentContext)).toMatchObject([
      { version: unchanged ? 1 : 2, paid: false, sourcePaymentUnverified: true },
    ]);
    const input = {
      appointmentVersion: currentVersion + 1,
      amountCents: 10000,
      reference: "Full external receipt",
    };
    expect((await call(owner, path, "PUT", { ...input, amountCents: 0 })).status).toBe(400);
    const recorded = await call(owner, path, "PUT", input);
    expect(recorded.status, await recorded.clone().text()).toBe(200);
    expect(await recorded.json()).toMatchObject({
      appointmentVersion: currentVersion + 2,
      settlement: { amountCents: 10000 },
    });
    expect(await t.db.select().from(checkoutTable)).toHaveLength(0);
  },
);

test("the owner can reconcile a full Booksy settlement without a receipt or a second charge", async () => {
  const path = `/admin/commerce/appointments/${appointmentId}/imported-settlement`;
  const input = {
    appointmentVersion: 1,
    amountCents: 10000,
    reference: "Private original receipt",
  };
  expect((await call(owner, path, "PUT", input)).status).toBe(409);
  await t.db.insert(appointmentContext).values({
    appointmentId,
    servicePosition: 0,
    source: "booksy",
    sourceRef: "settlement-test",
    invoiced: true,
    paid: null,
  });
  expect((await call(staff, path, "PUT", input)).status).toBe(403);
  expect((await call(owner, path, "PUT", { ...input, amountCents: 2000 })).status).toBe(400);
  expect((await call(owner, path, "PUT", { ...input, appointmentVersion: 2 })).status).toBe(409);
  const responses = await Promise.all([
    call(owner, path, "PUT", input),
    call(owner, path, "PUT", input),
  ]);
  const [first, retry] = await Promise.all(
    responses.map(async (res) => {
      expect(res.status, await res.clone().text()).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      return importedSettlementResponseSchema.parse(await res.json());
    }),
  );
  expect(first).toMatchObject({
    settlement: { amountCents: 10000, reference: input.reference },
  });
  expect(retry).toEqual(first);
  expect(
    (await call(owner, path, "PUT", { ...input, reference: "Different evidence" })).status,
  ).toBe(409);
  expect((await call(staff, path)).status).toBe(403);
  expect(await (await call(owner, path)).json()).toEqual(first);

  const range = "?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  const calendar = await (await call(owner, `/appointments/calendar${range}`)).text();
  expect(JSON.parse(calendar)).toMatchObject({
    appointments: [{ id: appointmentId, version: 2, externallySettled: true }],
  });
  expect(calendar).not.toContain(input.reference);
  expect(await (await call(owner, `/admin/commerce/unpaid${range}`)).json()).toEqual({
    appointments: [],
  });
  expect(
    (
      await call(owner, "/admin/commerce/checkouts", "POST", {
        appointmentId,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);
  expect(await t.db.select().from(checkoutTable)).toHaveLength(0);
  expect(await t.db.select().from(checkoutPayment)).toHaveLength(0);
  expect(await t.db.select().from(appointmentContext)).toMatchObject([
    { invoiced: true, paid: null },
  ]);
  await t.db.delete(appointmentContext).where(eq(appointmentContext.appointmentId, appointmentId));
  expect(
    (
      await call(owner, "/admin/commerce/checkouts", "POST", {
        appointmentId,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);
  const audit = await t.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.action, "commerce.imported_settlement_recorded"));
  expect(audit).toHaveLength(1);
});

test.each(["current", "legacy", "refunded"] as const)(
  "changed Booksy payment evidence safely reopens a %s payment review",
  async (kind) => {
    await t.db.insert(appointmentContext).values({
      appointmentId,
      servicePosition: 0,
      source: "booksy",
      sourceRef: "synthetic-changing-partial",
      paid: false,
      invoiced: false,
    });
    const path = `/admin/commerce/appointments/${appointmentId}/imported-partial-payment`;
    const first = { appointmentVersion: 1, amountCents: 3500, reference: "First source receipt" };
    expect((await call(owner, path, "PUT", first)).status).toBe(200);
    if (kind === "legacy") {
      await t.db
        .update(auditLog)
        .set({
          metadata: { paidInBooksyCents: 3500, dueInCitameCents: 6500, reference: first.reference },
        })
        .where(eq(auditLog.action, "commerce.imported_partial_payment_recorded"));
    }
    let range = "from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
    const getDesk = async () =>
      unpaidAppointmentsSchema.parse(
        await (
          await call(
            owner,
            `/admin/commerce/unpaid?${range}&booksyPaymentReview=1&booksyBalanceReview=1`,
          )
        ).json(),
      );
    await t.db
      .update(appointmentContext)
      .set({ internalNote: "Follow-up note" })
      .where(eq(appointmentContext.appointmentId, appointmentId));
    expect((await getDesk()).appointments[0]?.externalBalance).toEqual({
      paidInBooksyCents: 3500,
      dueInCitameCents: 6500,
    });
    const input = {
      rows: [
        {
          appointmentId,
          appointmentVersion: 2,
          contextVersion: 1,
          servicePosition: 0,
          sourceRef: "synthetic-changing-partial",
          requestedStaffId: null,
          internalNote: "Follow-up note",
          customerComment: null,
          paid: true,
          invoiced: true,
        },
      ],
    };
    const preview = await call(owner, "/appointments/booksy-context/preview", "POST", input);
    expect(preview.status, await preview.clone().text()).toBe(200);
    const { reviewHash, paymentReviewsReopened } = booksyContextReviewSchema.parse(
      await preview.json(),
    );
    expect(paymentReviewsReopened).toBe(1);
    expect(
      (await call(owner, "/appointments/booksy-context/import", "POST", { input, reviewHash }))
        .status,
    ).toBe(200);
    expect(await getDesk()).toMatchObject({
      appointments: [],
      billingReview: [{ id: appointmentId, reasons: ["booksy_balance_changed"] }],
    });
    const replica = syncPullResponseSchema.parse(
      await (
        await call(owner, "/sync/pull?since=0&booksyPaymentReview=1&booksyBalanceReview=1")
      ).json(),
    );
    const synced = replica.changes.find(({ id }) => id === appointmentId)?.data;
    expect(synced).toMatchObject({ version: 3, billingReviewReasons: ["booksy_balance_changed"] });
    expect(synced).not.toHaveProperty("externalBalance");
    const compatibility = syncPullResponseSchema.parse(
      await (await call(owner, "/sync/pull?since=0&booksyPaymentReview=1")).json(),
    );
    expect(compatibility.changes.find(({ id }) => id === appointmentId)?.data).toMatchObject({
      billingReviewReasons: ["unknown_amount"],
    });
    const detail = `/appointments/${appointmentId}/calendar-entry`;
    expect(await (await call(owner, detail)).json()).toMatchObject({
      billingReviewReasons: ["unknown_amount"],
    });
    expect(await (await call(owner, `${detail}?booksyBalanceReview=1`)).json()).toMatchObject({
      billingReviewReasons: ["booksy_balance_changed"],
    });
    expect(
      (
        await call(owner, "/admin/commerce/checkouts", "POST", {
          appointmentId,
          idempotencyKey: crypto.randomUUID(),
        })
      ).status,
    ).toBe(409);
    expect((await call(owner, path, "PUT", first)).status).toBe(409);
    if (kind === "legacy") {
      const settled = await call(
        owner,
        `/admin/commerce/appointments/${appointmentId}/imported-settlement`,
        "PUT",
        { appointmentVersion: 3, amountCents: 10000, reference: "Verified full external payment" },
      );
      expect(settled.status, await settled.clone().text()).toBe(200);
      expect(await getDesk()).toEqual({ appointments: [] });
      expect(await t.db.select().from(checkoutPayment)).toHaveLength(0);
      return;
    }
    const corrected = {
      appointmentVersion: 3,
      amountCents: 8000,
      reference: "Latest source receipt",
    };
    expect((await call(owner, path, "PUT", corrected)).status).toBe(200);
    const originalCheckoutKey = crypto.randomUUID();
    const sale = await checkout(owner, { idempotencyKey: originalCheckoutKey });
    expect(sale.totalCents).toBe(2000);
    let paymentId: string | undefined;
    if (kind === "refunded") {
      const payment = await pay(sale.id, "external_card", 2000);
      expect(payment.status).toBe(201);
      paymentId = ((await payment.json()) as { payment: { id: string } }).payment.id;
      await t.db
        .update(appointment)
        .set({
          startsAt: new Date("2026-03-01T12:00:00Z"),
          endsAt: new Date("2026-03-01T13:00:00Z"),
          status: "completed",
        })
        .where(eq(appointment.id, appointmentId));
      range = "from=2026-03-01T00:00:00Z&to=2026-03-02T00:00:00Z";
    }
    const correction = {
      rows: [
        {
          ...input.rows[0],
          appointmentVersion: 4,
          contextVersion: 2,
          paymentEvidenceChanged: true,
        },
      ],
    };
    if (kind === "refunded") {
      const nonFinancial = {
        rows: [{ ...correction.rows[0], internalNote: "Cannot change past notes" }],
      };
      expect(
        (await call(owner, "/appointments/booksy-context/preview", "POST", nonFinancial)).status,
      ).toBe(400);
      const withoutEvidence = {
        rows: [{ ...correction.rows[0], paymentEvidenceChanged: undefined }],
      };
      expect(
        (await call(owner, "/appointments/booksy-context/preview", "POST", withoutEvidence)).status,
      ).toBe(400);
    }
    const nextPreview = await call(
      owner,
      "/appointments/booksy-context/preview",
      "POST",
      correction,
    );
    expect(nextPreview.status, await nextPreview.clone().text()).toBe(200);
    const next = (await nextPreview.json()) as {
      reviewHash: string;
      paymentReviewsReopened?: number;
    };
    expect(next.paymentReviewsReopened).toBe(1);
    expect(
      (
        await call(owner, "/appointments/booksy-context/import", "POST", {
          input: correction,
          reviewHash: next.reviewHash,
        })
      ).status,
    ).toBe(200);
    const repeated = await call(owner, "/appointments/booksy-context/import", "POST", {
      input: correction,
      reviewHash: next.reviewHash,
    });
    expect(repeated.status).toBe(200);
    expect(
      booksyContextReviewSchema.parse(await repeated.json()).paymentReviewsReopened,
    ).toBeUndefined();
    expect((await pay(sale.id, "external_card", 2000)).status).toBe(409);
    const readReceipt = async () =>
      checkoutSchema.parse(
        await (await call(owner, `/admin/commerce/checkouts/${sale.id}`)).json(),
      );
    expect((await readReceipt()).externalBalance).toEqual({
      paidInBooksyCents: 8000,
      dueInCitameCents: 2000,
    });
    expect((await call(owner, path, "PUT", { ...corrected, appointmentVersion: 5 })).status).toBe(
      409,
    );
    if (paymentId) {
      const refund = (amountCents: number) =>
        call(owner, `/admin/commerce/payments/${paymentId}/refunds`, "POST", {
          amountCents,
          reason: "Return the previous Citame balance",
          idempotencyKey: crypto.randomUUID(),
        });
      const command = {
        appointmentVersion: 5,
        amountCents: 9000,
        reference: "Verified revised source receipt",
      };
      await expect(refund(500)).resolves.toHaveProperty("status", 201);
      expect((await call(owner, path, "PUT", command)).status).toBe(409);
      await expect(refund(1500)).resolves.toHaveProperty("status", 201);
      const oldReceipt = await readReceipt();
      expect(oldReceipt).toMatchObject({
        status: "refunded",
        paidCents: 2000,
        refundedCents: 2000,
      });
      expect(await (await call(owner, path)).json()).toEqual({
        appointmentVersion: 5,
        originalTotalCents: 10000,
      });
      expect((await call(staff, path, "PUT", command)).status).toBe(403);
      expect((await call(owner, path, "PUT", { ...command, amountCents: 10000 })).status).toBe(400);
      expect((await t.db.select().from(checkoutTable))[0]?.supersededAt).toBeNull();
      const confirmations = await Promise.all(
        [command, command].map((body) => call(owner, path, "PUT", body)),
      );
      const externalBalance = { paidInBooksyCents: 9000, dueInCitameCents: 1000 };
      for (const response of confirmations) {
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toEqual({ appointmentVersion: 6, externalBalance });
      }
      expect(await getDesk()).toMatchObject({
        appointments: [{ id: appointmentId, externalBalance }],
      });
      expect((await checkout(owner, { idempotencyKey: originalCheckoutKey })).id).toBe(sale.id);
      const replacements = await Promise.all([checkout(), checkout()]);
      const [replacement] = replacements;
      expect(replacement).toMatchObject({ externalBalance, totalCents: 1000, balanceCents: 1000 });
      expect(replacements[1]?.id).toBe(replacement?.id);
      expect(replacement?.id).not.toBe(sale.id);
      if (!replacement) throw new Error("Missing balance checkout");
      expect(await getDesk()).toMatchObject({
        appointments: [
          { id: appointmentId, receiptBalance: { id: replacement.id, balanceCents: 1000 } },
        ],
      });
      expect((await pay(sale.id, "external_card", 1000)).status).toBe(409);
      expect((await pay(replacement.id, "external_card", 1001)).status).toBe(409);
      expect((await pay(replacement.id, "external_card", 1000)).status).toBe(201);
      expect(await getDesk()).toEqual({ appointments: [] });
      expect(await readReceipt()).toEqual(oldReceipt);
      const recorded = await t.db.select().from(checkoutTable);
      expect(recorded).toHaveLength(2);
      expect(recorded.find(({ id }) => id === sale.id)?.supersededAt).toBeInstanceOf(Date);
      expect(recorded.find(({ id }) => id === replacement.id)?.supersededAt).toBeNull();
      const replica = syncPullResponseSchema.parse(
        await (
          await call(owner, `/sync/pull?since=${compatibility.nextCursor}&booksyBalanceReview=1`)
        ).json(),
      );
      expect(replica.changes.find(({ id }) => id === appointmentId)?.data).toMatchObject({
        version: 6,
        externalBalance,
        serviceBadges: [{ paid: true, billingSource: "citame" }],
      });
      return;
    }
    expect(await t.db.select().from(checkoutPayment)).toHaveLength(0);
    expect((await call(owner, `/admin/commerce/checkouts/${sale.id}/void`, "POST")).status).toBe(
      200,
    );
    expect(
      (
        await call(owner, path, "PUT", {
          appointmentVersion: 5,
          amountCents: 9000,
          reference: "Verified revised source receipt",
        })
      ).status,
    ).toBe(200);
    expect((await checkout()).totalCents).toBe(1000);
    expect(await readReceipt()).toMatchObject({
      status: "void",
      externalBalance: { paidInBooksyCents: 8000, dueInCitameCents: 2000 },
    });
  },
);

test("the owner can verify a full Booksy payment after the Citame receipt is fully refunded", async () => {
  await t.db.insert(appointmentContext).values({
    appointmentId,
    servicePosition: 0,
    source: "booksy",
    sourceRef: "synthetic-refunded-balance",
    paid: true,
  });
  const base = `/admin/commerce/appointments/${appointmentId}`;
  expect(
    (
      await call(owner, `${base}/imported-partial-payment`, "PUT", {
        appointmentVersion: 1,
        amountCents: 3500,
        reference: "First Booksy receipt",
      })
    ).status,
  ).toBe(200);
  const previous = await checkout();
  const attempted = await pay(previous.id, "online_card", 6500);
  expect(attempted.status).toBe(201);
  const { payment: bankPayment } = (await attempted.json()) as {
    payment: { id: string; order: string };
  };
  expect((await notify(bankPayment.order, { Ds_Response: "0190", Ds_Amount: "6500" })).status).toBe(
    200,
  );
  expect((await call(owner, `/admin/commerce/checkouts/${previous.id}/void`, "POST")).status).toBe(
    200,
  );
  const sale = await checkout();
  const paid = await pay(sale.id, "external_card", 6500);
  expect(paid.status).toBe(201);
  const { payment } = (await paid.json()) as { payment: { id: string } };
  const change = {
    rows: [
      {
        appointmentId,
        appointmentVersion: 2,
        contextVersion: 1,
        servicePosition: 0,
        sourceRef: "synthetic-refunded-balance",
        requestedStaffId: null,
        internalNote: null,
        customerComment: null,
        invoiced: null,
        paid: true,
        paymentEvidenceChanged: true,
      },
    ],
  };
  const preview = await call(owner, "/appointments/booksy-context/preview", "POST", change);
  expect(preview.status, await preview.clone().text()).toBe(200);
  const { reviewHash } = booksyContextReviewSchema.parse(await preview.json());
  expect(
    (
      await call(owner, "/appointments/booksy-context/import", "POST", {
        input: change,
        reviewHash,
      })
    ).status,
  ).toBe(200);
  const command = {
    appointmentVersion: 3,
    amountCents: 10000,
    reference: "Verified full Booksy receipt",
  };
  const verify = (who = owner) => call(who, `${base}/imported-settlement`, "PUT", command);
  expect((await verify()).status).toBe(409);
  const refund = (amountCents: number) =>
    call(owner, `/admin/commerce/payments/${payment.id}/refunds`, "POST", {
      amountCents,
      reason: "Returned the Citame payment",
      idempotencyKey: crypto.randomUUID(),
    });
  expect((await refund(2000)).status).toBe(201);
  expect((await verify()).status).toBe(409);
  expect((await refund(4500)).status).toBe(201);
  const receiptPath = `/admin/commerce/checkouts/${sale.id}`;
  const readReceipt = async () =>
    checkoutSchema.parse(await (await call(owner, receiptPath)).json());
  const before = await readReceipt();
  expect(before).toMatchObject({ status: "refunded", paidCents: 6500, refundedCents: 6500 });
  expect((await verify(staff)).status).toBe(403);
  expect((await verify()).status).toBe(409);
  expect((await notify(bankPayment.order, { Ds_Amount: "6500" })).status).toBe(200);
  expect((await verify()).status).toBe(409);
  const requested = await call(
    owner,
    `/admin/commerce/payments/${bankPayment.id}/refunds`,
    "POST",
    {
      amountCents: 6500,
      reason: "Return the late capture on the void receipt",
      idempotencyKey: crypto.randomUUID(),
    },
  );
  expect(requested.status, await requested.clone().text()).toBe(201);
  const { id: bankRefundId } = (await requested.json()) as { id: string };
  await t.db
    .update(checkoutRefund)
    .set({ status: "reconciliation" })
    .where(eq(checkoutRefund.id, bankRefundId));
  expect((await verify()).status).toBe(409);
  expect(
    (
      await call(owner, `/admin/commerce/refunds/${bankRefundId}/reconcile`, "POST", {
        outcome: "succeeded",
        reference: "Synthetic bank refund proof",
      })
    ).status,
  ).toBe(200);
  const beforeSync = syncPullResponseSchema.parse(
    await (await call(owner, "/sync/pull?since=0&limit=500")).json(),
  );
  const recorded = await verify();
  expect(recorded.status, await recorded.clone().text()).toBe(200);
  const saved = importedSettlementResponseSchema.parse(await recorded.json());
  expect(saved).toMatchObject({ appointmentVersion: 4, settlement: { amountCents: 10000 } });
  expect(await (await verify()).json()).toEqual(saved);
  expect(await readReceipt()).toEqual(before);
  expect(await t.db.select().from(checkoutTable)).toHaveLength(2);
  expect(await t.db.select().from(checkoutRefund)).toHaveLength(3);
  const synced = syncPullResponseSchema.parse(
    await (await call(owner, `/sync/pull?since=${beforeSync.nextCursor}&limit=500`)).json(),
  );
  const updated = synced.changes.find(({ id }) => id === appointmentId);
  expect(updated?.data).toMatchObject({
    externallySettled: true,
    version: 4,
    serviceBadges: [{ paid: true, invoiced: false, billingSource: "booksy" }],
  });
  expect(updated?.data).not.toHaveProperty("externalBalance");
  expect(updated?.data).not.toHaveProperty("reference");
  const [audit] = await t.db
    .select({ metadata: auditLog.metadata })
    .from(auditLog)
    .where(eq(auditLog.action, "commerce.imported_settlement_recorded"));
  expect(audit?.metadata.refundedCheckoutId).toBe(sale.id);
  const due = "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  expect(await (await call(owner, due)).json()).toEqual({ appointments: [] });
  expect((await pay(sale.id, "external_card", 6500)).status).toBe(409);
});

test("a verified Booksy part-payment leaves only the outstanding balance collectible", async () => {
  await t.db.insert(appointmentContext).values({
    appointmentId,
    servicePosition: 0,
    source: "booksy",
    sourceRef: "synthetic-partial-payment",
    paid: true,
    invoiced: true,
  });
  const readSync = async (since: number) =>
    syncPullResponseSchema.parse(
      await (await call(owner, `/sync/pull?since=${since}&limit=500`)).json(),
    );
  const initial = await readSync(0);
  expect(initial.changes.find(({ id }) => id === appointmentId)?.data).toMatchObject({
    billingReviewReasons: ["paid_in_booksy", "invoiced_in_booksy"],
    serviceBadges: [{ invoiced: true, paid: true, billingSource: "booksy" }],
  });
  const path = `/admin/commerce/appointments/${appointmentId}/imported-partial-payment`;
  const input = {
    appointmentVersion: 1,
    amountCents: 3500,
    reference: "Private installment receipt",
  };
  expect((await call(staff, path)).status).toBe(403);
  const preview = await call(owner, path);
  expect(preview.headers.get("cache-control")).toBe("private, no-store");
  expect(await preview.json()).toEqual({ appointmentVersion: 1, originalTotalCents: 10000 });
  expect((await call(staff, path, "PUT", input)).status).toBe(403);
  expect((await call(owner, path, "PUT", { ...input, amountCents: 10000 })).status).toBe(400);
  const [confirmation, retry] = await Promise.all([
    call(owner, path, "PUT", input),
    call(owner, path, "PUT", input),
  ]);
  expect(confirmation.status, await confirmation.clone().text()).toBe(200);
  expect(retry.status).toBe(200);
  const externalBalance = { paidInBooksyCents: 3500, dueInCitameCents: 6500 };
  expect(await confirmation.json()).toEqual({ appointmentVersion: 2, externalBalance });
  expect(await (await call(owner, path)).json()).toEqual({
    appointmentVersion: 2,
    externalBalance,
  });
  expect(await t.db.select().from(checkoutPayment)).toHaveLength(0);
  expect(await t.db.select().from(checkoutTable)).toHaveLength(0);
  expect((await call(owner, path, "PUT", { ...input, amountCents: 4000 })).status).toBe(409);
  const range = "?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  const unpaid = await (await call(owner, `/admin/commerce/unpaid${range}`)).text();
  expect(JSON.parse(unpaid)).toMatchObject({
    appointments: [{ id: appointmentId, externalBalance }],
  });
  expect(unpaid).not.toContain(input.reference);
  const calendar = async () =>
    calendarResponseSchema
      .parse(await (await call(owner, `/appointments/calendar${range}`)).json())
      .appointments.find(({ id }) => id === appointmentId);
  const expectedPartial = {
    externalBalance,
    serviceBadges: [{ invoiced: true, paid: false, billingSource: "booksy" }],
  };
  const webPartial = await calendar();
  expect(webPartial).toMatchObject(expectedPartial);
  expect(webPartial?.billingReviewReasons).toBeUndefined();
  const review = await readSync(initial.nextCursor);
  const synced = review.changes.find(({ id }) => id === appointmentId)?.data;
  expect(synced).toMatchObject(expectedPartial);
  expect(synced).not.toHaveProperty("billingReviewReasons");
  expect(JSON.stringify(review)).not.toContain(input.reference);
  const annotations = await call(owner, `/appointments/${appointmentId}/context`);
  expect(await annotations.json()).toMatchObject({ rows: [{ paid: true, invoiced: true }] });

  const backfill = await Bun.file(
    new URL(
      "../../../../../packages/db/drizzle/0076_sync_calendar_annotation_badges.sql",
      import.meta.url,
    ),
  ).text();
  await t.db.transaction(async (tx) => {
    for (const statement of backfill.split("--> statement-breakpoint")) {
      await tx.execute(sql.raw(statement.trim()));
    }
  });
  const replayed = await readSync(review.nextCursor);
  expect(replayed.changes.find(({ id }) => id === appointmentId)?.data).toEqual(synced);
  expect(await t.db.select().from(checkoutPayment)).toHaveLength(0);
  const discounted = await call(owner, "/admin/commerce/checkouts", "POST", {
    appointmentId,
    discountCents: 100,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(discounted.status).toBe(400);
  const sale = await checkout();
  expect(sale).toMatchObject({
    externalBalance,
    lines: [{ kind: "external_balance", unitAmountCents: 6500 }],
    totalCents: 6500,
    balanceCents: 6500,
    paidCents: 0,
  });
  expect((await pay(sale.id, "external_card", 10000)).status).toBe(409);
  expect((await pay(sale.id, "external_card", 6500)).status).toBe(201);
  const final = checkoutSchema.parse(
    await (await call(owner, `/admin/commerce/checkouts/${sale.id}`)).json(),
  );
  expect(final).toMatchObject({ status: "paid", paidCents: 6500, balanceCents: 0 });
  const recorded = {
    externalBalance,
    serviceBadges: [{ invoiced: true, paid: true, billingSource: "citame" }],
  };
  expect(await calendar()).toMatchObject(recorded);
  const collected = (await readSync(replayed.nextCursor)).changes.find(
    ({ id }) => id === appointmentId,
  );
  expect(collected?.data).toMatchObject(recorded);
  expect(collected?.data).not.toHaveProperty("billingReviewReasons");
  expect(await t.db.select().from(checkoutPayment)).toMatchObject([{ amountCents: 6500 }]);
  expect(await (await call(owner, `/admin/commerce/unpaid${range}`)).json()).toEqual({
    appointments: [],
  });
});

test("a native imported service with no quoted amount is never checked out as free", async () => {
  await t.db
    .update(appointmentService)
    .set({ sourceUnpriced: true, priceCents: 0 })
    .where(eq(appointmentService.appointmentId, appointmentId));
  const view = await call(
    owner,
    "/appointments/calendar?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z",
  );
  expect(await view.json()).toMatchObject({
    appointments: [
      {
        services: [{ sourceUnpriced: true }],
        billingReviewReasons: ["unknown_amount"],
      },
    ],
  });
  const blocked = await call(owner, "/admin/commerce/checkouts", "POST", {
    appointmentId,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(blocked.status).toBe(409);
  const review = await call(
    owner,
    "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z",
  );
  expect(await review.json()).toMatchObject({
    appointments: [],
    billingReview: [{ id: appointmentId, reasons: ["unknown_amount"] }],
  });
});

test("an owner can verify an unknown price once without changing the original or creating a sale", async () => {
  const [line] = await t.db
    .update(appointmentService)
    .set({ sourceUnpriced: true, priceCents: 0 })
    .where(eq(appointmentService.appointmentId, appointmentId))
    .returning();
  const path = `/admin/commerce/appointments/${appointmentId}/imported-price`;
  const input = {
    appointmentVersion: 1,
    reference: "Reviewed quote fixture",
    lines: [{ id: line!.id, amountCents: 3650 }],
  };
  expect((await call(staff, path, "PUT", input)).status).toBe(403);
  expect((await call(staff, path)).status).toBe(403);
  const preview = await call(owner, path);
  expect(preview.headers.get("cache-control")).toBe("private, no-store");
  expect(await preview.json()).toMatchObject({ appointmentVersion: 1, lines: [{ id: line!.id }] });
  expect((await call(owner, path, "PUT", { ...input, appointmentVersion: 2 })).status).toBe(409);
  expect(
    (
      await call(owner, path, "PUT", {
        ...input,
        lines: [{ id: crypto.randomUUID(), amountCents: 3650 }],
      })
    ).status,
  ).toBe(400);
  const [first, retry] = await Promise.all([
    call(owner, path, "PUT", input),
    call(owner, path, "PUT", input),
  ]);
  expect(first.status, await first.clone().text()).toBe(200);
  expect(retry.status, await retry.clone().text()).toBe(200);
  expect((await call(owner, path)).status).toBe(409);
  const changed = await call(owner, path, "PUT", {
    ...input,
    lines: [{ id: line!.id, amountCents: 5500 }],
  });
  expect(changed.status).toBe(409);
  expect(await t.db.select().from(appointmentService)).toMatchObject([
    { id: line!.id, priceCents: 0, sourceUnpriced: true, reviewedPriceCents: 3650 },
  ]);
  const audits = await t.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.action, "commerce.imported_price_reviewed"));
  expect(audits).toHaveLength(1);
  expect(audits[0]?.metadata.reference).toBe(input.reference);
  expect(await t.db.select().from(checkoutTable)).toHaveLength(0);
  const due = await call(
    owner,
    "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z",
  );
  expect(await due.json()).toMatchObject({
    appointments: [{ id: appointmentId, version: 2, services: [{ priceCents: 3650 }] }],
  });
  expect(await checkout()).toMatchObject({ subtotalCents: 3650, paidCents: 0, status: "open" });
});

test("a verified price keeps the Booksy hold until the owner reconciles the partial payment", async () => {
  const existing = await checkout();
  const [line] = await t.db
    .update(appointmentService)
    .set({ sourceUnpriced: true, priceCents: 0 })
    .where(eq(appointmentService.appointmentId, appointmentId))
    .returning();
  const path = `/admin/commerce/appointments/${appointmentId}/imported-price`;
  const input = {
    appointmentVersion: 1,
    reference: "Reviewed quote fixture",
    lines: [{ id: line!.id, amountCents: 3650 }],
  };
  expect((await call(owner, path)).status).toBe(409);
  expect((await call(owner, path, "PUT", input)).status).toBe(409);
  expect((await call(owner, `/admin/commerce/checkouts/${existing.id}/void`, "POST")).status).toBe(
    200,
  );
  await t.db.insert(appointmentContext).values({
    appointmentId,
    servicePosition: 0,
    source: "booksy",
    sourceRef: "synthetic-invoice",
    invoiced: true,
  });
  const partial = `/admin/commerce/appointments/${appointmentId}/imported-partial-payment`;
  expect((await call(owner, partial)).status).toBe(409);
  expect((await call(staff, path)).status).toBe(403);
  expect((await call(owner, path)).status).toBe(200);
  expect((await call(owner, path, "PUT", input)).status).toBe(200);
  expect(await t.db.select().from(appointmentService)).toMatchObject([
    { priceCents: 0, sourceUnpriced: true, reviewedPriceCents: 3650 },
  ]);
  expect(await t.db.select().from(appointmentContext)).toMatchObject([{ invoiced: true }]);
  const range = "?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  expect(await (await call(owner, `/admin/commerce/unpaid${range}`)).json()).toMatchObject({
    appointments: [],
    billingReview: [{ id: appointmentId, reasons: ["invoiced_in_booksy"] }],
  });
  expect(
    (
      await call(owner, "/admin/commerce/checkouts", "POST", {
        appointmentId,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);
  expect(await (await call(owner, partial)).json()).toEqual({
    appointmentVersion: 2,
    originalTotalCents: 3650,
  });
  const payment = { appointmentVersion: 2, amountCents: 1000, reference: "Deposit receipt" };
  expect((await call(owner, partial, "PUT", { ...payment, appointmentVersion: 1 })).status).toBe(
    409,
  );
  expect((await call(owner, partial, "PUT", payment)).status).toBe(200);
  expect(await t.db.select().from(checkoutPayment)).toHaveLength(0);
  expect(await checkout()).toMatchObject({
    lines: [{ kind: "external_balance", unitAmountCents: 2650 }],
    totalCents: 2650,
    paidCents: 0,
    balanceCents: 2650,
  });
});

test("builds totals from immutable appointment snapshots, not a browser total", async () => {
  const result = await checkout(owner, { discountCents: 1000, tipCents: 500 });
  expect(result).toMatchObject({
    status: "open",
    subtotalCents: 10000,
    discountCents: 1000,
    tipCents: 500,
    totalCents: 9500,
    balanceCents: 9500,
    paidCents: 0,
  });
  expect(result.lines[0]).toMatchObject({ description: "Haircut", unitAmountCents: 10000 });
  expect(
    (
      await call(client, "/me/checkouts", "POST", {
        appointmentId,
        discountCents: 9999,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(403);
});
test("clients see and pay only their own orders and cannot record manual cash", async () => {
  const result = await checkout(client);
  expect((await call(other, `/me/checkouts/${result.id}`)).status).toBe(404);
  expect((await pay(result.id, "online_card", 10000, crypto.randomUUID(), other)).status).toBe(404);
  expect((await pay(result.id, "cash", 10000, crypto.randomUUID(), client)).status).toBe(403);
  expect((await call(null, "/admin/commerce/checkouts")).status).toBe(401);
  expect((await call(client, "/admin/commerce/checkouts")).status).toBe(403);
});
test("a hosted checkout stays unpaid until a matching signed bank notification", async () => {
  const sale = await checkout(client);
  const response = await pay(sale.id, "online_card", 10000, crypto.randomUUID(), client);
  expect(response.status).toBe(201);
  const started = (await response.json()) as {
    payment: { id: string; order: string; status: string };
    form: { action: string };
  };
  const continuation = `/checkouts/${sale.id}/payments/${started.payment.id}/continue`;
  const resume = await call(client, `/me${continuation}`, "POST", {});
  expect(resume.status).toBe(200);
  expect(resume.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await resume.json()).toEqual(started.form);
  expect((await call(other, `/me${continuation}`, "POST", {})).status).toBe(404);
  const ownerResume = await call(owner, `/admin/commerce${continuation}`, "POST", {});
  expect(await ownerResume.json()).toEqual(started.form);
  expect(started.form.action).toContain("sis-t.redsys.es");
  expect(started.payment.status).toBe("pending");
  expect(
    checkoutSchema.parse(await (await call(client, `/me/checkouts/${sale.id}`)).json()).paidCents,
  ).toBe(0);
  expect((await notify(started.payment.order, {}, true)).status).toBe(400);
  expect((await notify(started.payment.order, { Ds_Amount: "1" })).status).toBe(400);
  expect((await notify(started.payment.order)).status).toBe(200);
  expect((await notify(started.payment.order)).status).toBe(200);
  const paid = checkoutSchema.parse(await (await call(client, `/me/checkouts/${sale.id}`)).json());
  expect(paid).toMatchObject({
    status: "paid",
    paidCents: 10000,
    balanceCents: 0,
  });
  expect(paid.payments).toHaveLength(1);
  expect((await call(client, `/me${continuation}`, "POST", {})).status).toBe(409);
  expect((await notify(started.payment.order, { Ds_Response: "0190" })).status).toBe(200);
  expect(
    checkoutSchema.parse(await (await call(client, `/me/checkouts/${sale.id}`)).json()).status,
  ).toBe("paid");
});
test("a stale generation in a Desktop cookie session cannot start a bank order", async () => {
  const sale = await checkout();
  const response = await t.app.request(`/admin/commerce/checkouts/${sale.id}/payments`, {
    method: "POST",
    headers: {
      cookie: owner.cookie,
      "content-type": "application/json",
      "x-citame-generation": "obsolete",
    },
    body: JSON.stringify({
      method: "online_bizum",
      amountCents: 10000,
      idempotencyKey: crypto.randomUUID(),
    }),
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "sync_generation_changed" } });
  const current = checkoutSchema.parse(
    await (await call(owner, `/admin/commerce/checkouts/${sale.id}`)).json(),
  );
  expect(current.payments).toHaveLength(0);
});

test("a bank decline releases the balance and pending attempts prevent a second collection", async () => {
  const sale = await checkout();
  const started = (await (await pay(sale.id, "online_bizum", 10000)).json()) as {
    payment: { order: string };
  };
  expect((await pay(sale.id, "online_card", 10000)).status).toBe(409);
  await notify(started.payment.order, { Ds_Response: "0190" });
  const current = checkoutSchema.parse(
    await (await call(owner, `/admin/commerce/checkouts/${sale.id}`)).json(),
  );
  expect(current).toMatchObject({ status: "open", paidCents: 0 });
  expect(current.payments[0]?.status).toBe("failed");
  expect((await pay(sale.id, "online_card", 10000)).status).toBe(201);
});
test("checkout and payment idempotency reject changed payloads and concurrent overspending", async () => {
  const key = crypto.randomUUID();
  const a = await checkout(owner, { idempotencyKey: key });
  const replay = await call(owner, "/admin/commerce/checkouts", "POST", {
    appointmentId,
    idempotencyKey: key,
  });
  expect(checkoutSchema.parse(await replay.json()).id).toBe(a.id);
  expect(
    (
      await call(owner, "/admin/commerce/checkouts", "POST", {
        appointmentId,
        idempotencyKey: key,
        tipCents: 100,
      })
    ).status,
  ).toBe(409);
  const paymentKey = crypto.randomUUID();
  const first = await pay(a.id, "online_card", 10000, paymentKey);
  const second = await pay(a.id, "online_card", 10000, paymentKey);
  expect(((await first.json()) as { payment: { id: string } }).payment.id).toBe(
    ((await second.json()) as { payment: { id: string } }).payment.id,
  );
  expect((await pay(a.id, "online_card", 1000, paymentKey)).status).toBe(409);
});
test("cash sessions reconcile partial payments, movements, tips and refunds exactly once", async () => {
  expect(
    (await call(client, "/admin/commerce/cash-sessions", "POST", { openingCents: 5000 })).status,
  ).toBe(403);
  const opened = await call(owner, "/admin/commerce/cash-sessions", "POST", { openingCents: 5000 });
  expect(opened.status).toBe(201);
  const session = (await opened.json()) as { id: string };
  expect(
    (await call(owner, "/admin/commerce/cash-sessions", "POST", { openingCents: 0 })).status,
  ).toBe(409);
  const sale = await checkout(owner, { tipCents: 500 });
  const key = crypto.randomUUID();
  const cash = await pay(sale.id, "cash", 5000, key, staff);
  expect(cash.status).toBe(201);
  await pay(sale.id, "cash", 5000, key, staff);
  expect((await pay(sale.id, "external_card", 5500, crypto.randomUUID(), staff)).status).toBe(201);
  const paid = checkoutSchema.parse(
    await (await call(owner, `/admin/commerce/checkouts/${sale.id}`)).json(),
  );
  expect(paid).toMatchObject({ paidCents: 10500, balanceCents: 0, status: "paid" });
  const paymentId = ((await cash.json()) as { payment: { id: string } }).payment.id;
  const refundKey = crypto.randomUUID();
  const body = { amountCents: 1000, reason: "Partial refund", idempotencyKey: refundKey };
  expect(
    (await call(staff, `/admin/commerce/payments/${paymentId}/refunds`, "POST", body)).status,
  ).toBe(403);
  expect(
    (await call(owner, `/admin/commerce/payments/${paymentId}/refunds`, "POST", body)).status,
  ).toBe(201);
  await call(owner, `/admin/commerce/payments/${paymentId}/refunds`, "POST", body);
  expect(
    checkoutSchema.parse(await (await call(owner, `/admin/commerce/checkouts/${sale.id}`)).json())
      .refundedCents,
  ).toBe(1000);
  const closed = await call(owner, `/admin/commerce/cash-sessions/${session.id}/close`, "POST", {
    countedCents: 8900,
  });
  expect(closed.status).toBe(200);
  expect(await closed.json()).toMatchObject({
    expectedCents: 9000,
    countedCents: 8900,
    differenceCents: -100,
  });
});

test("reviewed cash commands replay against their original register and reject stale counts", async () => {
  const base = "/admin/commerce/cash-sessions";
  const open = { sessionId: crypto.randomUUID(), openingCents: 5000 };
  const write = (path: string, input: object) => call(owner, path, "POST", input);
  expect(await (await write(base, open)).json()).toMatchObject({ id: open.sessionId });
  expect((await write(base, { ...open, openingCents: 50 })).status).toBe(409);
  const deposit = {
    sessionId: open.sessionId,
    kind: "deposit",
    amountCents: 1000,
    reason: "Verified receipt",
    idempotencyKey: crypto.randomUUID(),
  };
  const adjust = (input: object) => write(`${base}/adjust`, input);
  expect(await (await adjust(deposit)).json()).toMatchObject({ expectedCents: 6000 });
  const close = (reviewedExpectedCents: number) =>
    write(`${base}/${open.sessionId}/close`, { reviewedExpectedCents, countedCents: 5900 });
  expect((await close(5000)).status).toBe(409);
  expect(await (await close(6000)).json()).toMatchObject({ differenceCents: -100 });
  const next = { sessionId: crypto.randomUUID(), openingCents: 200 };
  expect((await write(base, next)).status).toBe(201);
  expect(await (await write(base, open)).json()).toMatchObject({
    id: open.sessionId,
    countedCents: 5900,
  });
  expect(await (await adjust(deposit)).json()).toMatchObject({
    id: open.sessionId,
    expectedCents: 6000,
    movements: [{ amountCents: 1000 }],
  });
  expect((await adjust({ ...deposit, idempotencyKey: crypto.randomUUID() })).status).toBe(409);
  expect(await (await call(owner, `${base}/current`)).json()).toMatchObject({
    session: { id: next.sessionId, expectedCents: 200, movements: [] },
  });
});

test("concurrent partial cash payments cannot exceed the order and cash counts cannot be rewritten", async () => {
  const opened = (await (
    await call(owner, "/admin/commerce/cash-sessions", "POST", { openingCents: 0 })
  ).json()) as { id: string };
  const sale = await checkout();
  const results = await Promise.all([pay(sale.id, "cash", 7000), pay(sale.id, "cash", 7000)]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  const view = checkoutSchema.parse(
    await (await call(owner, `/admin/commerce/checkouts/${sale.id}`)).json(),
  );
  expect(view).toMatchObject({ paidCents: 7000, balanceCents: 3000 });
  expect(
    (
      await call(owner, `/admin/commerce/cash-sessions/${opened.id}/close`, "POST", {
        countedCents: 7000,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await call(owner, `/admin/commerce/cash-sessions/${opened.id}/close`, "POST", {
        countedCents: 0,
      })
    ).status,
  ).toBe(409);
  expect((await pay(sale.id, "cash", 3000)).status).toBe(409);
});
test("currency mismatches and cross-origin browser mutations cannot create a charge", async () => {
  await t.db.update(appointmentService).set({ currency: "ARS" });
  expect(
    (
      await call(owner, "/admin/commerce/checkouts", "POST", {
        appointmentId,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(400);
  const response = await t.app.request("/admin/commerce/checkouts", {
    method: "POST",
    headers: {
      cookie: owner.cookie,
      origin: "https://attacker.example",
      "content-type": "application/json",
    },
    body: JSON.stringify({ appointmentId, idempotencyKey: crypto.randomUUID() }),
  });
  expect(response.status).toBe(403);
});
test("financial mutations are audited and duplicate callbacks do not create duplicate audit entries", async () => {
  const sale = await checkout();
  const started = (await (await pay(sale.id, "online_card", 10000)).json()) as {
    payment: { order: string };
  };
  await notify(started.payment.order);
  await notify(started.payment.order);
  const rows = await t.db.execute<{ action: string }>(
    sql`select action from audit_log where action like 'commerce.%' order by created_at`,
  );
  expect(rows.map((row) => row.action)).toEqual([
    "commerce.checkout_created",
    "commerce.payment_started",
    "commerce.payment_settled",
  ]);
});

test("a client can open an existing staff-priced receipt without overriding its discount", async () => {
  const sale = await checkout(owner, { discountCents: 1000 });
  const response = await call(client, "/me/checkouts", "POST", {
    appointmentId,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(response.status).toBe(201);
  expect(checkoutSchema.parse(await response.json())).toMatchObject({
    id: sale.id,
    totalCents: 9000,
    discountCents: 1000,
  });
});
test("register withdrawals cannot create negative physical cash", async () => {
  await call(owner, "/admin/commerce/cash-sessions", "POST", { openingCents: 5000 });
  expect(
    (
      await call(owner, "/admin/commerce/cash-sessions/adjust", "POST", {
        kind: "withdrawal",
        amountCents: 5001,
        reason: "Supplier payment",
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);
});

test("oversized and repeated bank form fields are rejected as invalid notifications", async () => {
  for (const body of [`a=${"a".repeat(16001)}`, "Ds_Signature=x&Ds_Signature=y"]) {
    const response = await t.app.request("/payments/redsys/notify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    expect(response.status).toBe(400);
  }
});

test("late successful bank notifications remain in the ledger as excess funds requiring a refund", async () => {
  const sale = await checkout();
  const old = (await (await pay(sale.id, "online_card", 10000)).json()) as {
    payment: { id: string; order: string };
  };
  await notify(old.payment.order, { Ds_Response: "0190" });
  const current = (await (await pay(sale.id, "online_card", 10000)).json()) as {
    payment: { order: string };
  };
  await notify(current.payment.order);
  await notify(old.payment.order);
  const view = (await (await call(owner, `/admin/commerce/checkouts/${sale.id}`)).json()) as {
    paidCents: number;
    overpaidCents: number;
  };
  expect(view).toMatchObject({ paidCents: 20000, overpaidCents: 10000 });
  const refund = await call(owner, `/admin/commerce/payments/${old.payment.id}/refunds`, "POST", {
    amountCents: 10000,
    reason: "Return duplicate bank capture",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refund.status).toBe(201);
});
test("an abandoned bank attempt can be reconciled by an owner after checking the bank portal", async () => {
  const sale = await checkout();
  const payment = (await (await pay(sale.id, "online_card", 10000)).json()) as {
    payment: { id: string };
  };
  const body = { outcome: "failed", reference: "Bank portal confirms no charge REF-902" };
  const path = `/admin/commerce/payments/${payment.payment.id}/reconcile`;
  expect((await call(staff, path, "POST", body)).status).toBe(403);
  expect((await call(owner, path, "POST", body)).status).toBe(409);
  await t.db.execute(
    sql`update checkout_payment set updated_at = now() - interval '2 minutes' where id = ${payment.payment.id}`,
  );
  expect((await call(owner, path, "POST", body)).status).toBe(200);
  expect((await pay(sale.id, "external_card", 10000)).status).toBe(201);
});

test("a cash refund cannot spend cash absent from a newly opened drawer", async () => {
  const firstSession = (await (
    await call(owner, "/admin/commerce/cash-sessions", "POST", { openingCents: 0 })
  ).json()) as { id: string };
  const sale = await checkout();
  const paid = (await (await pay(sale.id, "cash", 10000)).json()) as { payment: { id: string } };
  await call(owner, `/admin/commerce/cash-sessions/${firstSession.id}/close`, "POST", {
    countedCents: 10000,
  });
  await call(owner, "/admin/commerce/cash-sessions", "POST", { openingCents: 0 });
  expect(
    (
      await call(owner, `/admin/commerce/payments/${paid.payment.id}/refunds`, "POST", {
        amountCents: 1000,
        reason: "Customer return",
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);
});
test("discount tax allocation stays within each line and uses exact integer ratios", async () => {
  const response = await call(owner, "/admin/commerce/checkouts", "POST", {
    lines: [
      {
        kind: "custom",
        description: "Bulk retail",
        quantity: 3,
        unitAmountCents: 666666665,
        taxBasisPoints: 10000,
      },
      {
        kind: "custom",
        description: "Small item",
        quantity: 1,
        unitAmountCents: 2,
        taxBasisPoints: 10000,
      },
    ],
    discountCents: 999999999,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(response.status).toBe(201);
  const receipt = await response.json();
  expect(checkoutSchema.safeParse(receipt).success).toBe(true);
  expect(receipt).toMatchObject({ totalCents: 999999998, taxCents: 499999999 });
  const pennies = await call(owner, "/admin/commerce/checkouts", "POST", {
    lines: [1, 2, 3].map((i) => ({
      kind: "custom",
      description: `Item ${i}`,
      quantity: 1,
      unitAmountCents: 1,
      taxBasisPoints: 10000,
    })),
    discountCents: 2,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(pennies.status).toBe(201);
  expect(await pennies.json()).toMatchObject({ totalCents: 1, taxCents: 1 });
});

test("walk-in catalog services use canonical prices and do not create appointments", async () => {
  await t.db
    .update(service)
    .set({ currency: "EUR", priceCents: 2500 })
    .where(eq(service.id, f.haircutId));
  const response = await call(owner, "/admin/commerce/checkouts", "POST", {
    lines: [{ kind: "service", serviceId: f.haircutId, quantity: 2 }],
    idempotencyKey: crypto.randomUUID(),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const order = checkoutSchema.parse(await response.json());
  expect(order.appointmentId).toBeNull();
  expect(order.totalCents).toBe(5000);
  expect(order.lines[0]).toMatchObject({
    kind: "service",
    serviceId: f.haircutId,
    description: "Haircut",
    quantity: 2,
    unitAmountCents: 2500,
  });
  const tampered = await call(owner, "/admin/commerce/checkouts", "POST", {
    lines: [{ kind: "service", serviceId: f.haircutId, quantity: 1, unitAmountCents: 1 }],
    idempotencyKey: crypto.randomUUID(),
  });
  expect(tampered.status).toBe(400);
});

test("walk-in catalog services reject inactive, foreign-currency and incompatible extras", async () => {
  const request = (serviceId: string) =>
    call(owner, "/admin/commerce/checkouts", "POST", {
      lines: [{ kind: "service", serviceId, quantity: 1 }],
      idempotencyKey: crypto.randomUUID(),
    });
  expect((await request(f.haircutId)).status).toBe(400);
  await t.db
    .update(service)
    .set({ currency: "EUR", active: false })
    .where(eq(service.id, f.haircutId));
  expect((await request(f.haircutId)).status).toBe(400);
  await t.db.update(service).set({ active: true }).where(eq(service.id, f.haircutId));
  const [extra] = await t.db
    .insert(service)
    .values({
      name: "Extra",
      catalogKind: "addon",
      durationMinutes: 0,
      priceCents: 500,
      currency: "EUR",
    })
    .returning();
  if (!extra) throw Error("Missing extra");
  await t.db.insert(serviceAddon).values({ addonId: extra.id, serviceId: f.haircutId });
  expect((await request(extra.id)).status).toBe(400);
  const valid = await call(owner, "/admin/commerce/checkouts", "POST", {
    lines: [
      { kind: "service", serviceId: f.haircutId, quantity: 1 },
      { kind: "service", serviceId: extra.id, quantity: 1 },
    ],
    idempotencyKey: crypto.randomUUID(),
  });
  expect(valid.status, await valid.clone().text()).toBe(201);
  expect(
    (
      await call(client, "/me/checkouts", "POST", {
        lines: [{ kind: "service", serviceId: f.haircutId, quantity: 1 }],
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(403);
});

test("transactions paginate, filter statuses and search receipt lines within the authorized scope", async () => {
  const first = await checkout(owner);
  await pay(first.id, "external_card", 10000);
  await call(owner, "/admin/commerce/checkouts", "POST", {
    lines: [{ kind: "custom", description: "Retail other", quantity: 1, unitAmountCents: 2000 }],
    idempotencyKey: crypto.randomUUID(),
  });
  const page = await call(owner, "/admin/commerce/checkouts?page=2&pageSize=1");
  const data = (await page.json()) as { total: number; checkouts: { id: string }[] };
  expect(data.total).toBe(2);
  expect(data.checkouts).toHaveLength(1);
  const filtered = (await (
    await call(owner, "/admin/commerce/checkouts?status=paid&method=external_card&search=Haircut")
  ).json()) as { total: number; checkouts: { id: string }[] };
  expect(filtered.total).toBe(1);
  expect(filtered.checkouts[0]?.id).toBe(first.id);
  expect(
    (
      await call(
        owner,
        "/admin/commerce/checkouts?from=2026-12-01T00:00:00Z&to=2026-11-01T00:00:00Z",
      )
    ).status,
  ).toBe(400);
});

test("transaction summaries cover the whole filtered local period with scoped payments and refunds", async () => {
  await t.db.update(salonSettings).set({ timezone: "Europe/Madrid" });
  expect(
    (await call(owner, "/admin/commerce/cash-sessions", "POST", { openingCents: 0 })).status,
  ).toBe(201);
  const first = await checkout();
  const charge = await pay(first.id, "cash", 6000);
  expect(charge.status).toBe(201);
  const { payment } = (await charge.json()) as { payment: { id: string } };
  expect((await pay(first.id, "external_card", 4000)).status).toBe(201);
  for (const amountCents of [1000, 500]) {
    const refund = await call(owner, `/admin/commerce/payments/${payment.id}/refunds`, "POST", {
      amountCents,
      reason: "Test refund",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(refund.status).toBe(201);
  }

  const addReceipt = async (createdAt: Date) => {
    const response = await call(owner, "/admin/commerce/checkouts", "POST", {
      staffId: f.beaId,
      lines: [{ kind: "custom", description: "Haircut trial", quantity: 1, unitAmountCents: 2000 }],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(response.status).toBe(201);
    const receipt = checkoutSchema.parse(await response.json());
    expect((await pay(receipt.id, "external_card", 2000)).status).toBe(201);
    await t.db.update(checkoutTable).set({ createdAt }).where(eq(checkoutTable.id, receipt.id));
    return receipt.id;
  };
  const second = await addReceipt(new Date("2026-03-01T08:00:00Z"));
  await addReceipt(new Date("2026-02-28T22:59:59Z"));
  await t.db
    .update(checkoutTable)
    .set({ createdAt: new Date("2026-02-28T23:00:00Z") })
    .where(eq(checkoutTable.id, first.id));

  const path = "/admin/commerce/checkouts?pageSize=1&search=Haircut&method=external_card";
  const get = async (who: Actor, filters: string) => {
    const response = await call(who, `${path}${filters}`);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    return checkoutListSchema.parse(await response.json());
  };
  const expected = [{ period: "2026-03-01", receipts: 2, paidCents: 12000, refundedCents: 1500 }];
  for (const [page, id] of [
    [1, second],
    [2, first.id],
  ] as const) {
    const daily = await get(owner, `&page=${page}&groupBy=day`);
    expect(daily.total).toBe(3);
    expect(daily.checkouts.map((receipt) => receipt.id)).toEqual([id]);
    expect(daily.groupTotals).toEqual({ timezone: "Europe/Madrid", rows: expected });
  }
  const march = await get(owner, "&groupBy=month&from=2026-02-28T23:00:00Z&status=paid");
  expect(march.total).toBe(1);
  expect(march.groupTotals?.rows).toEqual([
    { period: "2026-03-01", receipts: 1, paidCents: 2000, refundedCents: 0 },
  ]);
  const own = await get(staff, "&groupBy=day");
  expect(own.total).toBe(1);
  expect(own.groupTotals?.rows).toEqual([
    { period: "2026-03-01", receipts: 1, paidCents: 10000, refundedCents: 1500 },
  ]);
  expect((await get(owner, "&page=4&groupBy=month")).groupTotals?.rows).toEqual([]);
  expect((await get(owner, "")).groupTotals).toBeUndefined();
  expect((await call(client, `${path}&groupBy=month`)).status).toBe(403);
});

test("a client's transaction list and summaries obey the operator's receipt permissions", async () => {
  const own = await checkout();
  const addReceipt = async (staffId: string, clientId: string | null) => {
    const response = await call(owner, "/admin/commerce/checkouts", "POST", {
      staffId,
      clientId,
      lines: [{ kind: "custom", description: "Test receipt", quantity: 1, unitAmountCents: 100 }],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return checkoutSchema.parse(await response.json());
  };
  const colleague = await addReceipt(f.beaId, client.clientId);
  await addReceipt(f.anaId, other.clientId);
  await t.db
    .update(checkoutTable)
    .set({ createdAt: new Date("2026-03-01T08:00:00Z") })
    .where(inArray(checkoutTable.id, [own.id, colleague.id]));
  const path = `/admin/commerce/checkouts?clientId=${client.clientId}&groupBy=month&pageSize=1`;
  const list = async (who: Actor, page: number) => {
    const response = await call(who, `${path}&page=${page}`);
    expect(response.status).toBe(200);
    return checkoutListSchema.parse(await response.json());
  };
  const visible = await Promise.all([list(owner, 1), list(owner, 2)]);
  expect(visible.flatMap(({ checkouts }) => checkouts.map(({ id }) => id)).sort()).toEqual(
    [own.id, colleague.id].sort(),
  );
  for (const page of visible) {
    expect(page.total).toBe(2);
    expect(page.groupTotals?.rows[0]?.receipts).toBe(2);
  }
  const professional = await list(staff, 1);
  expect(professional.total).toBe(1);
  expect(professional.checkouts.map(({ id }) => id)).toEqual([own.id]);
  expect(professional.groupTotals?.rows[0]?.receipts).toBe(1);
  expect((await call(client, path)).status).toBe(403);
});

test("transaction summaries match visible local months when clocks roll back across midnight", async () => {
  await t.db.update(salonSettings).set({ timezone: "America/Goose_Bay" });
  const later = await checkout();
  const response = await call(owner, "/admin/commerce/checkouts", "POST", {
    lines: [{ kind: "custom", description: "Test receipt", quantity: 1, unitAmountCents: 100 }],
    idempotencyKey: crypto.randomUUID(),
  });
  expect(response.status).toBe(201);
  const earlier = checkoutSchema.parse(await response.json());
  await t.db
    .update(checkoutTable)
    .set({ createdAt: new Date("2009-11-01T03:01:30Z") })
    .where(eq(checkoutTable.id, later.id));
  await t.db
    .update(checkoutTable)
    .set({ createdAt: new Date("2009-11-01T03:00:30Z") })
    .where(eq(checkoutTable.id, earlier.id));

  const path = "/admin/commerce/checkouts?groupBy=month";
  const list = async (query: string) => {
    const response = await call(owner, `${path}${query}`);
    expect(response.status).toBe(200);
    return checkoutListSchema.parse(await response.json());
  };
  const october = { period: "2009-10-01", receipts: 1, paidCents: 0, refundedCents: 0 };
  const totals = [{ period: "2009-11-01", receipts: 1, paidCents: 0, refundedCents: 0 }, october];
  expect((await list("")).groupTotals?.rows).toEqual(totals);
  expect((await list("&pageSize=1")).groupTotals?.rows).toEqual([october]);
});

test("the unpaid desk shows confirmed mixed tenders and keeps unresolved bank payments separate", async () => {
  const path = "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  const list = async () => unpaidAppointmentsSchema.parse(await (await call(owner, path)).json());
  expect((await list()).appointments[0]?.receiptBalance).toBeUndefined();
  const sale = await checkout();
  expect(
    (await call(owner, "/admin/commerce/cash-sessions", "POST", { openingCents: 0 })).status,
  ).toBe(201);
  expect((await pay(sale.id, "cash", 2000)).status).toBe(201);
  expect((await pay(sale.id, "external_card", 3000)).status).toBe(201);
  expect((await list()).appointments[0]?.receiptBalance).toEqual({
    id: sale.id,
    confirmedCents: 5000,
    balanceCents: 5000,
    pricePending: false,
    paymentInProgress: false,
  });

  const initiated = await pay(sale.id, "online_card", 5000);
  expect(initiated.status).toBe(201);
  const { payment } = (await initiated.json()) as { payment: { id: string; order: string } };
  expect((await list()).appointments[0]?.receiptBalance).toEqual({
    id: sale.id,
    confirmedCents: 5000,
    balanceCents: null,
    pricePending: false,
    paymentInProgress: true,
  });
  await t.db
    .update(checkoutPayment)
    .set({ status: "reconciliation" })
    .where(eq(checkoutPayment.id, payment.id));
  expect((await list()).appointments[0]?.receiptBalance).toMatchObject({
    confirmedCents: 5000,
    balanceCents: null,
    pricePending: false,
    paymentInProgress: true,
  });
  // Simulate the other bank path from the same pending attempt.
  await t.db
    .update(checkoutPayment)
    .set({ status: "pending" })
    .where(eq(checkoutPayment.id, payment.id));
  expect((await notify(payment.order, { Ds_Amount: "5000" })).status).toBe(200);
  expect((await list()).appointments).toEqual([]);
});

test("the unpaid desk follows original receipt permissions when an appointment changes professional", async () => {
  const sale = await checkout();
  expect((await pay(sale.id, "external_card", 3000)).status).toBe(201);
  await t.db.update(appointment).set({ staffId: f.beaId }).where(eq(appointment.id, appointmentId));
  const colleague = await actor(t, "staff", "next@commerce.test", { staffProfileId: f.beaId });
  const path = "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  const restricted = unpaidAppointmentsSchema.parse(await (await call(colleague, path)).json());
  expect(restricted.appointments[0]).toMatchObject({ id: appointmentId, receiptRestricted: true });
  expect(restricted.appointments[0]?.receiptBalance).toBeUndefined();
  expect((await call(colleague, `/admin/commerce/checkouts/${sale.id}`)).status).toBe(404);
  const resumeRestricted = await call(colleague, "/admin/commerce/checkouts", "POST", {
    appointmentId,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(resumeRestricted.status).toBe(404);
  expect(await t.db.select({ id: checkoutTable.id }).from(checkoutTable)).toEqual([
    { id: sale.id },
  ]);
  const ownerList = unpaidAppointmentsSchema.parse(await (await call(owner, path)).json());
  expect(ownerList.appointments[0]?.receiptBalance).toMatchObject({
    id: sale.id,
    confirmedCents: 3000,
    balanceCents: 7000,
  });
});

test("a provisional zero from a variable-price receipt stays in the unpaid desk", async () => {
  await t.db
    .update(appointmentService)
    .set({ priceType: "variable", priceCents: 0 })
    .where(eq(appointmentService.appointmentId, appointmentId));
  const sale = await checkout();
  expect(sale).toMatchObject({ status: "open", totalCents: 0 });
  const path = "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  const list = unpaidAppointmentsSchema.parse(await (await call(owner, path)).json());
  expect(list.appointments[0]?.receiptBalance).toEqual({
    id: sale.id,
    confirmedCents: 0,
    balanceCents: null,
    pricePending: true,
    paymentInProgress: false,
  });
});

test("a refunded excess bank capture does not leave a collectible row or verification warning", async () => {
  const sale = await checkout();
  const attempted = await pay(sale.id, "online_card", 10000);
  expect(attempted.status).toBe(201);
  const { payment } = (await attempted.json()) as { payment: { id: string; order: string } };
  await notify(payment.order, { Ds_Response: "0190" });
  expect((await pay(sale.id, "external_card", 5000)).status).toBe(201);
  await notify(payment.order);

  const path = "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  const read = async () => unpaidAppointmentsSchema.parse(await (await call(owner, path)).json());
  expect((await read()).appointments[0]?.receiptBalance).toMatchObject({
    id: sale.id,
    confirmedCents: 5000,
    balanceCents: null,
    pricePending: false,
    paymentInProgress: true,
  });
  const refund = await call(owner, `/admin/commerce/payments/${payment.id}/refunds`, "POST", {
    amountCents: 10000,
    reason: "Refund the late capture in the synthetic ledger",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refund.status, await refund.clone().text()).toBe(201);
  const { id } = (await refund.json()) as { id: string };
  await t.db
    .update(checkoutRefund)
    .set({ status: "reconciliation" })
    .where(eq(checkoutRefund.id, id));
  const reconciled = await call(owner, `/admin/commerce/refunds/${id}/reconcile`, "POST", {
    outcome: "succeeded",
    reference: "Synthetic bank refund proof",
  });
  expect(reconciled.status, await reconciled.clone().text()).toBe(200);
  expect((await read()).appointments).toEqual([]);
});

test("unpaid appointments stay settled beyond the latest hundred sales and respect staff scope", async () => {
  const range = "/admin/commerce/unpaid?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  const otherAppointment = await t.db
    .insert(appointment)
    .values({
      staffId: f.beaId,
      clientId: client.clientId!,
      startsAt: new Date("2026-03-09T14:00:00Z"),
      endsAt: new Date("2026-03-09T15:00:00Z"),
    })
    .returning();
  expect((await call(client, range)).status).toBe(403);
  const response = await call(staff, range);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  const before = (await response.json()) as { appointments: { id: string }[] };
  expect(before.appointments.map((row: { id: string }) => row.id)).toEqual([appointmentId]);
  const sale = await checkout();
  expect((await pay(sale.id, "external_card", 10000)).status).toBe(201);
  await t.db.execute(
    sql`update checkout set created_at=now()-interval '1 year' where id=${sale.id}`,
  );
  for (let index = 0; index < 101; index++) {
    const res = await call(owner, "/admin/commerce/checkouts", "POST", {
      lines: [
        { kind: "custom", description: `Later sale ${index}`, quantity: 1, unitAmountCents: 100 },
      ],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(res.status).toBe(201);
  }
  const after = (await (await call(owner, range)).json()) as { appointments: { id: string }[] };
  expect(after.appointments.map((row: { id: string }) => row.id)).toEqual([
    otherAppointment[0]!.id,
  ]);
  expect(await (await call(staff, range)).json()).toMatchObject({ appointments: [] });
});

test("cashiers can collect an inactive professional's historic appointments without exposing other sales to staff", async () => {
  const range = "?from=2026-03-09T00:00:00Z&to=2026-03-10T00:00:00Z";
  await t.db.update(staffProfile).set({ active: false }).where(eq(staffProfile.id, f.anaId));

  const calendar = calendarResponseSchema.parse(
    await (await call(owner, `/appointments/calendar${range}`)).json(),
  );
  expect(calendar.staff.map((member) => member.id)).not.toContain(f.anaId);
  expect(calendar.appointments).toEqual([]);
  const archived = calendarResponseSchema.parse(
    await (await call(owner, `/appointments/calendar${range}&staffIds=${f.anaId}`)).json(),
  );
  expect(archived.appointments.map((item) => item.id)).toEqual([appointmentId]);

  const colleague = await actor(t, "staff", "colleague@commerce.test", { staffProfileId: f.beaId });
  const unpaid = `/admin/commerce/unpaid${range}`;
  const due = async (who: Actor) => {
    const response = await call(who, unpaid);
    expect(response.status).toBe(200);
    return unpaidAppointmentsSchema.parse(await response.json());
  };
  expect((await due(owner)).appointments.map((item) => item.id)).toEqual([appointmentId]);
  expect((await due(colleague)).appointments).toEqual([]);

  await t.db
    .update(appointmentService)
    .set({ sourceUnpriced: true, priceCents: 0 })
    .where(eq(appointmentService.appointmentId, appointmentId));
  expect(await due(owner)).toMatchObject({
    appointments: [],
    billingReview: [{ id: appointmentId, staffId: f.anaId, reasons: ["unknown_amount"] }],
  });
  expect((await due(colleague)).billingReview ?? []).toEqual([]);
  await t.db
    .update(appointmentService)
    .set({ reviewedPriceCents: 10000 })
    .where(eq(appointmentService.appointmentId, appointmentId));

  const sale = await checkout();
  expect(sale.staffId).toBe(f.anaId);
  expect((await pay(sale.id, "external_card", 10000)).status).toBe(201);
  expect((await due(owner)).appointments).toEqual([]);
});

test("the selected profile discount is calculated by the server and clients cannot opt into operator pricing", async () => {
  await t.db
    .update(clientProfile)
    .set({ contactDetails: { discountBasisPoints: 1250 } })
    .where(eq(clientProfile.id, client.clientId!));
  const receipt = await checkout(owner, { useClientDiscount: true });
  expect(receipt).toMatchObject({ subtotalCents: 10000, discountCents: 1250, totalCents: 8750 });
  expect(
    (
      await call(client, "/me/checkouts", "POST", {
        appointmentId,
        useClientDiscount: true,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(403);
});

test("cash adjustment without a session cannot replay into a new drawer", async () => {
  const base = "/admin/commerce/cash-sessions";
  const first = crypto.randomUUID();
  const adjust = {
    kind: "deposit",
    amountCents: 1000,
    reason: "Verified receipt",
    idempotencyKey: crypto.randomUUID(),
  };
  const write = (path: string, input: object) => call(owner, base + path, "POST", input);
  expect((await write("", { sessionId: first, openingCents: 5000 })).status).toBe(201);
  expect((await write("/adjust", adjust)).status).toBe(200);
  expect((await write("/adjust", adjust)).status).toBe(200);
  expect((await write(`/${first}/close`, { countedCents: 6000 })).status).toBe(200);
  expect((await write("", { openingCents: 100 })).status).toBe(201);
  expect((await write("/adjust", adjust)).status).toBe(409);
  expect(await (await call(owner, `${base}/current`)).json()).toMatchObject({
    session: { expectedCents: 100, movements: [] },
  });
});

test("cash close only applies to the reviewed reopening of a drawer", async () => {
  const base = "/admin/commerce/cash-sessions";
  const id = crypto.randomUUID();
  const close = (reopenCount?: number) =>
    call(owner, `${base}/${id}/close`, "POST", {
      countedCents: 5000,
      reviewedExpectedCents: 5000,
      reopenCount,
    });
  expect((await call(owner, base, "POST", { sessionId: id, openingCents: 5000 })).status).toBe(201);
  expect((await close()).status).toBe(200);
  const reopen = await call(owner, `${base}/${id}/reopen`, "POST", {
    reason: "Review previous close",
  });
  expect(reopen.status).toBe(200);
  expect((await close()).status).toBe(409);
  expect((await close(0)).status).toBe(409);
  expect((await close(1)).status).toBe(200);
  expect((await close(1)).status).toBe(200);
});
