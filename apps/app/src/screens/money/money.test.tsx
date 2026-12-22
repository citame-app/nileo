import { describe, expect, open, type StubRequest, type StubResponse, test } from "nsh/test";

const server = "https://salon.example.com";
const api = `${server}/api`;
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const clientId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const appointmentId = "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a";
const receiptId = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
const lineId = "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c";
const paymentId = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
const refundId = "8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e";
const sessionId = "9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const service = {
  serviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
  name: "Manicura semipermanente",
  durationMinutes: 60,
  bufferMinutes: 0,
  priceCents: 2500,
  currency: "EUR",
};
const appointment = {
  id: appointmentId,
  staffId,
  clientId,
  startsAt: "2026-12-09T09:00:00.000Z",
  endsAt: "2026-12-09T10:00:00.000Z",
  status: "completed",
  notes: null,
  version: 2,
  services: [service],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-09T10:00:00.000Z",
  clientName: "Lucía Martín",
  serviceNames: [service.name],
};
const openReceipt = {
  id: receiptId,
  appointmentId,
  clientId,
  staffId,
  currency: "EUR",
  status: "open",
  subtotalCents: 2500,
  discountCents: 0,
  tipCents: 0,
  taxCents: 0,
  totalCents: 2500,
  paidCents: 0,
  refundedCents: 0,
  fulfilledAt: null,
  overpaidCents: 0,
  balanceCents: 2500,
  canRefund: true,
  lines: [
    {
      id: lineId,
      kind: "service",
      serviceId: service.serviceId,
      description: service.name,
      quantity: 1,
      unitAmountCents: 2500,
      taxBasisPoints: 0,
    },
  ],
  payments: [] as unknown[],
  refunds: [] as unknown[],
  createdAt: "2026-12-09T10:05:00.000Z",
};
const payment = {
  id: paymentId,
  method: "cash",
  amountCents: 2500,
  status: "succeeded",
  order: null,
  createdAt: "2026-12-09T10:06:00.000Z",
};
const paidReceipt = {
  ...openReceipt,
  status: "paid",
  paidCents: 2500,
  balanceCents: 0,
  payments: [payment],
};

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

type Session = {
  id: string;
  openingCents: number;
  openedAt: string;
  closedAt: string | null;
  countedCents: number | null;
  expectedCents: number;
  differenceCents: number | null;
  movements: { id: string; kind: string; reason: string; amountCents: number; createdAt: string }[];
};

/** Answers a route gives before its normal one (a lost answer, a proxy's 502), in order. */
type Failures = Record<string, StubResponse[]>;
type Routes = Record<string, StubResponse | ((request: StubRequest) => StubResponse)>;

function network(calls: Call[], start: { receipt: unknown | null }, failures: Failures = {}) {
  const routes = baseNetwork(calls, start);
  for (const [route, answers] of Object.entries(failures)) {
    const normal = routes[route];
    routes[route] = (request: StubRequest) => {
      const answer = answers.shift();
      if (answer === undefined)
        return typeof normal === "function" ? normal(request) : (normal ?? {});
      const [method] = route.split(" ");
      calls.push({
        method: method ?? "",
        url: request.url,
        body: JSON.parse(request.body || "{}"),
      });
      return answer;
    };
  }
  return routes;
}

function baseNetwork(calls: Call[], start: { receipt: unknown | null }): Routes {
  let receipt = start.receipt;
  let session: Session | null = null;
  const record = (method: string) => (request: { url: string; body?: string | null }) => {
    calls.push({ method, url: request.url, body: JSON.parse(request.body || "{}") });
  };
  return {
    [`POST ${api}/auth/app/token`]: {
      body: { access_token: "ca1.test", expires_in: 900, token_type: "Bearer" },
    },
    [`GET ${api}/me`]: {
      body: {
        user: { id: "u1", email: "eva@example.com", name: "Eva Ruiz", role: "owner" },
        staffId,
        accessPreset: null,
        clientId: null,
        phone: null,
      },
    },
    [`GET ${api}/salon`]: {
      body: {
        name: "Salón Prueba",
        timezone: "Europe/Madrid",
        slotGranularityMinutes: 15,
        minNoticeMinutes: 0,
        maxDaysAhead: 60,
      },
    },
    [`GET ${api}/appointments/calendar*`]: {
      body: {
        timezone: "Europe/Madrid",
        from: "2026-12-08T23:00:00.000Z",
        to: "2026-12-09T23:00:00.000Z",
        staff: [{ id: staffId, displayName: "Eva" }],
        appointments: [],
        timeOff: [],
        workingWindows: [],
      },
    },
    [`GET ${api}/admin/notifications/inbox*`]: {
      body: { page: 1, pageSize: 20, total: 0, entries: [] },
    },
    [`GET ${api}/appointments/${appointmentId}/calendar-entry*`]: { body: appointment },
    [`GET ${api}/admin/commerce/unpaid*`]: () => ({
      body: { appointments: receipt ? [] : [appointment] },
    }),
    [`GET ${api}/services*`]: { body: { services: [] } },
    [`GET ${api}/admin/commerce/capabilities`]: {
      body: {
        provider: "none",
        environment: null,
        card: false,
        bizum: false,
        giftCards: true,
        currency: "EUR",
      },
    },
    [`GET ${api}/admin/passes/eligible*`]: { body: { eligible: [] } },
    [`GET ${api}/admin/rewards/clients/*`]: {
      status: 404,
      body: { error: { code: "not_found", message: "No" } },
    },
    [`POST ${api}/admin/commerce/checkouts`]: (request: { url: string; body?: string | null }) => {
      record("POST")(request);
      receipt = openReceipt;
      return { status: 201, body: receipt };
    },
    [`GET ${api}/admin/commerce/checkouts?*`]: () => ({
      body: {
        page: 1,
        pageSize: 25,
        total: receipt ? 1 : 0,
        checkouts: receipt ? [receipt] : [],
        groupTotals: {
          timezone: "Europe/Madrid",
          rows: [{ period: "2026-12-09", receipts: 1, paidCents: 2500, refundedCents: 0 }],
        },
      },
    }),
    [`GET ${api}/admin/commerce/checkouts/${receiptId}`]: () => ({ body: receipt }),
    [`POST ${api}/admin/commerce/checkouts/${receiptId}/payments`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      record("POST")(request);
      receipt = paidReceipt;
      return {
        status: 201,
        body: {
          payment: {
            id: paymentId,
            order: null,
            amountCents: 2500,
            method: "cash",
            status: "succeeded",
          },
          form: null,
        },
      };
    },
    [`POST ${api}/admin/commerce/payments/${paymentId}/refunds`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      record("POST")(request);
      const refund = {
        id: refundId,
        paymentId,
        amountCents: 1000,
        status: "succeeded",
        cancelledAt: null,
        reason: "Esmalte saltado",
        createdAt: "2026-12-09T11:00:00.000Z",
      };
      receipt = {
        ...paidReceipt,
        status: "partially_refunded",
        refundedCents: 1000,
        refunds: [refund],
      };
      return { status: 201, body: refund };
    },
    // One register (the salon's default): the open drawer, or the last one counted.
    [`GET ${api}/admin/commerce/cash-sessions/drawers`]: () => ({
      body: {
        sessions: session && !session.closedAt ? [session] : [],
        closed: session?.closedAt ? [session] : [],
        maxOpen: 1,
        perStaff: false,
        canReopen: false,
      },
    }),
    [`POST ${api}/admin/commerce/cash-sessions`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      record("POST")(request);
      session = {
        id: sessionId,
        openingCents: 10000,
        openedAt: "2026-12-09T08:00:00.000Z",
        closedAt: null,
        countedCents: null,
        expectedCents: 10000,
        differenceCents: null,
        movements: [],
      };
      return { status: 201, body: session };
    },
    [`POST ${api}/admin/commerce/cash-sessions/adjust`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      record("POST")(request);
      if (!session) throw new Error("No session");
      session = {
        ...session,
        expectedCents: 12000,
        movements: [
          {
            id: "0d1e2f3a-4b5c-4d6e-9f7a-8b9c0d1e2f3a",
            kind: "deposit",
            reason: "Cambio",
            amountCents: 2000,
            createdAt: "2026-12-09T08:01:00.000Z",
          },
        ],
      };
      return { body: session };
    },
    [`POST ${api}/admin/commerce/cash-sessions/${sessionId}/close`]: (request: {
      url: string;
      body?: string | null;
    }) => {
      record("POST")(request);
      if (!session) throw new Error("No session");
      session = {
        ...session,
        closedAt: "2026-12-09T08:02:00.000Z",
        countedCents: 11500,
        differenceCents: -500,
      };
      return { body: session };
    },
  };
}

async function openMore(
  calls: Call[],
  receipt: unknown | null = null,
  failures: Failures = {},
  extra: Routes = {},
) {
  const app = await open("../../../App.tsx", {
    locale: "es-ES",
    platform: "macos" as const,
    width: 1100,
    height: 800,
    clock: { time: new Date("2026-12-09T11:00:00Z") },
    storage: {
      "citame.account": JSON.stringify({
        server,
        deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
      }),
    },
    network: { ...network(calls, { receipt }, failures), ...extra },
    modules: {
      "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
      "nsh-extra": { "Push.available": () => false },
    },
  });
  await app.waitFor("id:agenda");
  await app.press("role:tab[Más]");
  await app.waitFor("id:open-unpaid");
  return app;
}

const posted = (calls: Call[], path: string) =>
  calls.filter((call) => call.method === "POST" && call.url.endsWith(path));

const bizumId = "1d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a";
const feeId = "2e3f4a5b-6c7d-4e8f-9a0b-1c2d3e4f5a6b";

const terminalMethod = {
  id: "01900000-0000-7000-8000-000000000002",
  builtin: "external_card",
  name: null,
  kind: "card",
  enabled: true,
  position: 0,
  terminal: true,
};

describe("money", () => {
  test("charges with the salon's own counter method, without tips, and shows the footer", async () => {
    const calls: Call[] = [];
    const app = await openMore(
      calls,
      null,
      {},
      {
        [`GET ${api}/admin/commerce/capabilities`]: {
          body: {
            provider: "none",
            environment: null,
            card: false,
            bizum: false,
            giftCards: false,
            currency: "EUR",
            tipsEnabled: false,
            receiptFooter: "Gracias por tu visita",
            counterMethods: [
              {
                id: "01900000-0000-7000-8000-000000000001",
                builtin: "cash",
                name: null,
                kind: "cash",
                enabled: true,
                position: 0,
              },
              {
                id: "01900000-0000-7000-8000-000000000002",
                builtin: "external_card",
                name: null,
                kind: "card",
                enabled: false,
                position: 1,
              },
              {
                id: bizumId,
                builtin: null,
                name: "Bizum",
                kind: "other",
                enabled: true,
                position: 2,
              },
            ],
          },
        },
      },
    );
    await app.press("id:open-unpaid");
    await app.waitFor(`id:money-unpaid-${appointmentId}`);
    await app.press(`id:money-unpaid-${appointmentId}`);
    await app.waitFor("id:money-sale-create");
    expect(app.texts()).not.toContain("Propina");
    await app.press("id:money-sale-create");

    await app.waitFor("id:money-tender-amount");
    expect(app.texts()).not.toContain("Tarjeta");
    expect(app.texts()).toContain("Gracias por tu visita");
    await app.press("role:radio[Bizum]");
    app.onDialog((dialog) => {
      expect(dialog.message).toContain("Bizum");
      return "Cobrar";
    });
    await app.press("id:money-tender-pay");
    await app.waitFor("text:Pagado");
    const paid = posted(calls, `/checkouts/${receiptId}/payments`);
    expect(paid[0]?.body).toMatchObject({
      method: "external_other",
      counterMethodId: bizumId,
      amountCents: 2500,
    });
  });

  test("sends the amount to a connected terminal and shows the payment it confirms", async () => {
    const calls: Call[] = [];
    let approved = false;
    const charge = {
      id: "3f4a5b6c-7d8e-4f9a-8b1c-2d3e4f5a6b7c",
      checkoutId: receiptId,
      counterMethodId: terminalMethod.id,
      amountCents: 2500,
      status: "waiting",
      reference: null,
      paymentId: null as string | null,
      message: null,
      createdAt: "2026-12-09T10:05:30.000Z",
      expiresAt: "2026-12-09T10:10:30.000Z",
    };
    let sent = false;
    const answer = () =>
      approved ? { ...charge, status: "approved", paymentId } : sent ? charge : null;
    const app = await openMore(
      calls,
      openReceipt,
      {},
      {
        [`GET ${api}/admin/commerce/capabilities`]: {
          body: {
            provider: "none",
            environment: null,
            card: false,
            bizum: false,
            giftCards: false,
            currency: "EUR",
            counterMethods: [terminalMethod],
          },
        },
        [`GET ${api}/admin/commerce/checkouts/${receiptId}`]: () => ({
          body: approved ? paidReceipt : openReceipt,
        }),
        [`GET ${api}/admin/commerce/checkouts/${receiptId}/terminal-charges/current`]: () => ({
          body: { charge: answer() },
        }),
        [`POST ${api}/admin/commerce/checkouts/${receiptId}/terminal-charges`]: (request) => {
          calls.push({
            method: "POST",
            url: request.url,
            body: JSON.parse(request.body || "{}"),
          });
          sent = true;
          return { status: 201, body: charge };
        },
      },
    );
    await app.press("id:open-receipts");
    await app.waitFor(`id:money-receipt-${receiptId}`);
    await app.press(`id:money-receipt-${receiptId}`);
    await app.waitFor("id:money-tender-manual");
    app.onDialog(() => "Cobrar");
    await app.press("id:money-tender-pay");
    await app.waitFor("id:money-terminal-waiting");
    await app.waitFor("id:money-tender-pay", { state: "gone" });
    expect(posted(calls, "/terminal-charges")[0]?.body).toMatchObject({
      counterMethodId: terminalMethod.id,
      amountCents: 2500,
    });
    expect(posted(calls, `/checkouts/${receiptId}/payments`)).toHaveLength(0);
    approved = true;
    await app.waitFor("text:Pagado", { timeout: 6000 });
  });

  test("changes a booked price of an unpaid appointment and splits what it charges", async () => {
    const calls: Call[] = [];
    const nextId = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
    const lines = [{ ...openReceipt.lines[0], kind: "service", extra: false }];
    const revised = {
      ...openReceipt,
      id: nextId,
      totalCents: 2000,
      balanceCents: 2000,
      lines: [{ ...lines[0], unitAmountCents: 2000, adjustedFromCents: 2500 }],
    };
    const app = await openMore(
      calls,
      { ...openReceipt, appointmentId, lines },
      {},
      {
        [`GET ${api}/admin/commerce/checkouts/${nextId}`]: { body: { ...revised, appointmentId } },
        [`POST ${api}/admin/commerce/checkouts/${receiptId}/revise`]: (request) => {
          calls.push({ method: "POST", url: request.url, body: JSON.parse(request.body || "{}") });
          return { status: 201, body: { ...revised, appointmentId } };
        },
      },
    );
    await app.press("id:open-receipts");
    await app.waitFor(`id:money-receipt-${receiptId}`);
    await app.press(`id:money-receipt-${receiptId}`);
    await app.press("id:money-revise");
    const price = `id:money-booked-${openReceipt.lines[0]?.id}`;
    await app.waitFor(price);
    await app.clear(price);
    await app.type(price, "20");
    await app.type("id:money-sale-tip", "1");
    await app.press("id:money-sale-create");
    await app.waitFor("text:Antes: 25,00\u00a0€");
    expect(posted(calls, `/checkouts/${receiptId}/revise`)[0]?.body).toMatchObject({
      booked: [{ id: openReceipt.lines[0]?.id, unitAmountCents: 2000 }],
      lines: [],
      discountCents: 0,
      tipCents: 100,
    });
    await app.press("id:money-tender-split-2");
    expect(app.value("id:money-tender-amount")).toBe("10,00");
  });

  /** A visit of two appointments, each with its receipt, until `paid`. */
  const secondReceipt = {
    ...openReceipt,
    id: "ab8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
    totalCents: 1500,
    balanceCents: 1500,
  };
  const reviewToken = "a".repeat(64);
  const visitOf = (paid: boolean) => ({
    groupId: "bc8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
    source: "itinerary",
    paymentReview: paid
      ? null
      : {
          token: reviewToken,
          totalCents: 4000,
          allocations: [
            { receiptId, amountCents: 2500 },
            { receiptId: secondReceipt.id, amountCents: 1500 },
          ],
        },
    appointments: [
      { appointmentId, receipt: paid ? paidReceipt : openReceipt, serviceNames: [service.name] },
      {
        appointmentId: "cd8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
        receipt: secondReceipt,
        serviceNames: ["Pedicura"],
      },
    ].map((part) => ({
      ...part,
      staffId,
      staffName: "Eva",
      startsAt: "2026-12-09T09:00:00.000Z",
      status: "completed",
      settledExternally: false,
    })),
  });
  async function openVisit(calls: Call[], extra: Routes) {
    const visiting = { ...appointment, hasVisitCheckout: true };
    const app = await openMore(
      calls,
      openReceipt,
      {},
      {
        [`GET ${api}/appointments/${appointmentId}/calendar-entry*`]: { body: visiting },
        [`GET ${api}/appointments/calendar*`]: {
          body: {
            timezone: "Europe/Madrid",
            from: "2026-12-08T23:00:00.000Z",
            to: "2026-12-09T23:00:00.000Z",
            staff: [{ id: staffId, displayName: "Eva" }],
            appointments: [visiting],
            timeOff: [],
            workingWindows: [],
          },
        },
        ...extra,
      },
    );
    await app.press("role:tab[Agenda]");
    await app.waitFor(`id:appointment-${appointmentId}`);
    await app.press(`id:appointment-${appointmentId}`);
    await app.waitFor("id:appointment-visit");
    await app.press("id:appointment-visit");
    await app.waitFor("id:money-visit-pay");
    return app;
  }

  test("collects a whole visit once, even when the first answer is lost", async () => {
    const calls: Call[] = [];
    let paid = false;
    let lost = true;
    const app = await openVisit(calls, {
      [`POST ${api}/admin/commerce/visits/${appointmentId}/checkouts`]: () => ({
        body: visitOf(paid),
      }),
      [`POST ${api}/admin/commerce/visits/${appointmentId}/payments`]: (request) => {
        calls.push({ method: "POST", url: request.url, body: JSON.parse(request.body || "{}") });
        paid = true;
        if (lost) {
          lost = false;
          return { error: "connection reset" };
        }
        return {
          status: 201,
          body: { id: paymentId, method: "external_card", totalCents: 4000, allocations: [] },
        };
      },
    });
    expect(app.texts()).toContain("40,00\u00a0€");
    await app.press("role:radio[Tarjeta]");
    app.onDialog(() => "Cobrar");
    await app.press("id:money-visit-pay");
    await app.waitFor("id:money-visit-check");
    await app.press("id:money-visit-pay");
    await app.waitFor("text:Visita cobrada · 40,00\u00a0€");
    const sent = posted(calls, `/visits/${appointmentId}/payments`);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.body).toMatchObject({ method: "external_card", reviewToken });
    expect(sent[1]?.body).toEqual(sent[0]?.body as Record<string, unknown>);
    expect(app.count("id:money-visit-pay")).toBe(0);
  });

  test("sends the whole visit to the terminal in one charge", async () => {
    const calls: Call[] = [];
    let status: string | null = null;
    const charge = () => ({
      id: "3f4a5b6c-7d8e-4f9a-8b1c-2d3e4f5a6b7c",
      checkoutId: receiptId,
      counterMethodId: terminalMethod.id,
      amountCents: 4000,
      status,
      reference: null,
      paymentId: null,
      message: null,
      visitAppointmentId: appointmentId,
      createdAt: "2026-12-09T10:05:30.000Z",
      expiresAt: "2026-12-09T10:10:30.000Z",
    });
    const app = await openVisit(calls, {
      [`GET ${api}/admin/commerce/capabilities`]: {
        body: {
          provider: "none",
          environment: null,
          card: false,
          bizum: false,
          currency: "EUR",
          counterMethods: [terminalMethod],
        },
      },
      [`POST ${api}/admin/commerce/visits/${appointmentId}/checkouts`]: () => ({
        body: visitOf(status === "approved"),
      }),
      [`GET ${api}/admin/commerce/checkouts/${receiptId}/terminal-charges/current`]: () => ({
        body: { charge: status ? charge() : null },
      }),
      [`POST ${api}/admin/commerce/visits/${appointmentId}/terminal-charges`]: (request) => {
        calls.push({ method: "POST", url: request.url, body: JSON.parse(request.body || "{}") });
        status = "waiting";
        return { status: 201, body: charge() };
      },
    });
    await app.press("id:money-visit-pay");
    await app.waitFor("id:money-terminal-waiting");
    expect(posted(calls, "/terminal-charges")[0]?.body).toMatchObject({
      counterMethodId: terminalMethod.id,
      reviewToken,
    });
    status = "approved";
    await app.waitFor("text:Visita cobrada · 40,00\u00a0€", { timeout: 6000 });
  });

  test("changes who did a line on the receipt itself", async () => {
    const calls: Call[] = [];
    const otherId = "de8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
    const member = (id: string, displayName: string, active: boolean) => ({
      id,
      displayName,
      active,
      userId: null,
      serviceIds: [],
    });
    let current: unknown = openReceipt;
    const app = await openMore(
      calls,
      openReceipt,
      {},
      {
        [`GET ${api}/admin/staff`]: {
          body: { staff: [member(staffId, "Eva", true), member(otherId, "Marta", true)] },
        },
        [`GET ${api}/admin/commerce/checkouts/${receiptId}`]: () => ({ body: current }),
        [`PUT ${api}/admin/commerce/checkouts/${receiptId}/attribution`]: (request) => {
          calls.push({ method: "PUT", url: request.url, body: JSON.parse(request.body || "{}") });
          current = {
            ...openReceipt,
            lines: openReceipt.lines.map((line) => ({ ...line, staffId: otherId })),
          };
          return { body: current };
        },
      },
    );
    await app.press("id:open-receipts");
    await app.press(`id:money-receipt-${receiptId}`);
    await app.waitFor(`id:money-line-staff-${lineId}`);
    await app.press(`id:money-line-staff-${lineId}`);
    await app.press(`id:money-assign-${lineId}-${otherId}`);
    await app.waitFor(`id:money-assign-${lineId}-${otherId}`, { state: "gone" });
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
      lines: [{ id: lineId, staffId: otherId }],
    });
    expect(app.texts()).toContain("Marta");
  });

  test("a paid receipt issues a full invoice and returns a product to stock", async () => {
    const calls: Call[] = [];
    const productLine = {
      ...openReceipt.lines[0],
      kind: "product",
      serviceId: undefined,
      productId: "ef8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
      description: "Champú",
      quantity: 2,
      unitAmountCents: 1250,
    };
    const sold = {
      ...paidReceipt,
      lines: [productLine],
      fulfilledAt: "2026-12-09T10:06:00.000Z",
    };
    const record = (body: unknown) => (request: StubRequest) => {
      calls.push({ method: "POST", url: request.url, body: JSON.parse(request.body || "{}") });
      return { status: 201, body };
    };
    const invoices = { enabled: true, pending: false, canIssueFull: true, invoices: [] };
    const app = await openMore(
      calls,
      sold,
      {},
      {
        [`GET ${api}/admin/fiscal/checkouts/${receiptId}`]: { body: invoices },
        [`POST ${api}/admin/fiscal/checkouts/${receiptId}/full`]: record({
          ...invoices,
          canIssueFull: false,
        }),
        [`POST ${api}/admin/inventory/returns`]: (request) => {
          record(null)(request);
          return { error: "connection reset" };
        },
      },
    );
    await app.press("id:open-receipts");
    await app.press(`id:money-receipt-${receiptId}`);
    await app.press("id:money-invoice-full");
    await app.type("id:money-invoice-name", "Flores Sur SL");
    await app.type("id:money-invoice-address", "Calle Mayor 1");
    await app.type("id:money-invoice-tax-id", "12345678-a");
    await app.press("id:money-invoice-issue");
    await app.waitFor("text:Revisa el NIF, el carácter de control no coincide.");
    await app.clear("id:money-invoice-tax-id");
    await app.type("id:money-invoice-tax-id", "12.345.678-z");
    await app.press("id:money-invoice-issue");
    await app.waitFor("id:money-invoice-issue", { state: "gone" });
    expect(posted(calls, "/full")[0]?.body).toEqual({
      name: "Flores Sur SL",
      taxId: "12345678Z",
      address: "Calle Mayor 1",
    });

    await app.press("id:money-return");
    await app.clear("id:money-return-quantity");
    await app.type("id:money-return-quantity", "3");
    await app.type("id:money-return-reason", "Envase roto");
    await app.press("id:money-return-save");
    await app.waitFor("text:Escribe entre una y las unidades vendidas.");
    await app.clear("id:money-return-quantity");
    await app.type("id:money-return-quantity", "2");
    await app.press("id:money-return-save");
    // The answer was lost: only the same return can be sent again.
    await app.waitFor("text:Reintentar");
    await app.press("id:money-return-save");
    await app.waitUntil(() => posted(calls, "/inventory/returns").length === 2);
    const [first, second] = posted(calls, "/inventory/returns");
    expect(first?.body).toMatchObject({ checkoutLineId: lineId, quantity: 2 });
    expect(second?.body).toEqual(first?.body as Record<string, unknown>);
  });

  test("refunds the unused visits of a pass at the quoted amount", async () => {
    const calls: Call[] = [];
    const periodId = "fa8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
    const generation = "01234567-89ab-4cde-8f01-23456789abcd";
    const app = await openMore(
      calls,
      {
        ...paidReceipt,
        refundReviewGeneration: generation,
        lines: [{ ...openReceipt.lines[0], kind: "package_purchase", passPeriodId: periodId }],
      },
      {},
      {
        [`POST ${api}/admin/passes/refund-quote`]: (request) => {
          const { unitCount } = JSON.parse(request.body || "{}");
          return {
            body: {
              accessFee: false,
              amountCents: unitCount * 500,
              unitCount,
              excessCents: 0,
              availableUses: 5,
            },
          };
        },
      },
    );
    await app.press("id:open-receipts");
    await app.press(`id:money-receipt-${receiptId}`);
    await app.press(`id:money-refund-${paymentId}`);
    await app.waitFor("id:money-refund-units");
    await app.clear("id:money-refund-units");
    await app.type("id:money-refund-units", "2");
    await app.waitUntil(() => app.value("id:money-refund-amount") === "10,00");
    await app.type("id:money-refund-reason", "Se muda");
    app.onDialog(() => "Devolver");
    await app.press("id:money-refund-submit");
    await app.waitUntil(() => posted(calls, "/refunds").length === 1);
    expect(posted(calls, "/refunds")[0]?.body).toMatchObject({
      amountCents: 1000,
      passQuote: { periodId, generation, unitCount: 2 },
    });
  });

  test("waives a pending cancellation fee only with a reason", async () => {
    const calls: Call[] = [];
    let waived = false;
    const app = await openMore(
      calls,
      null,
      {},
      {
        [`GET ${api}/admin/commerce/cancellation-fees*`]: () => ({
          body: {
            fees: waived
              ? []
              : [
                  {
                    id: feeId,
                    appointmentId,
                    clientId,
                    clientName: "Lucía Martín",
                    staffId,
                    startsAt: "2026-12-09T09:00:00.000Z",
                    serviceNames: [service.name],
                    kind: "no_show",
                    feeCents: 1500,
                    coveredCents: 500,
                    amountCents: 1000,
                    status: "pending",
                    checkoutId: null,
                    waiverReason: null,
                    waivedAt: null,
                    createdAt: "2026-12-09T10:00:00.000Z",
                  },
                ],
          },
        }),
        [`POST ${api}/admin/commerce/cancellation-fees/${feeId}/waive`]: (request: StubRequest) => {
          calls.push({ method: "POST", url: request.url, body: JSON.parse(request.body || "{}") });
          waived = true;
          return {
            body: {
              id: feeId,
              appointmentId,
              clientId,
              clientName: "Lucía Martín",
              staffId,
              startsAt: "2026-12-09T09:00:00.000Z",
              serviceNames: [service.name],
              kind: "no_show",
              feeCents: 1500,
              coveredCents: 500,
              amountCents: 1000,
              status: "waived",
              checkoutId: null,
              waiverReason: "Cliente habitual",
              waivedAt: "2026-12-09T11:00:00.000Z",
              createdAt: "2026-12-09T10:00:00.000Z",
            },
          };
        },
      },
    );
    await app.press("id:open-unpaid");
    await app.waitFor(`id:money-fee-charge-${feeId}`);
    expect(app.texts()).toContain("Tasas de cancelación");
    await app.press(`id:money-fee-waive-${feeId}`);
    await app.waitFor("id:money-fee-reason");
    await app.press("id:money-fee-waive-confirm");
    await app.waitFor("text:Escribe por qué se omite la tasa.");
    expect(posted(calls, `/cancellation-fees/${feeId}/waive`).length).toBe(0);
    await app.type("id:money-fee-reason", "Cliente habitual");
    await app.press("id:money-fee-waive-confirm");
    await app.waitUntil(() => !app.texts().includes("Lucía Martín · Inasistencia"));
    expect(posted(calls, `/cancellation-fees/${feeId}/waive`)[0]?.body).toEqual({
      reason: "Cliente habitual",
    });
  });

  test("charges an appointment in cash and shows the change", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-unpaid");
    await app.waitFor(`id:money-unpaid-${appointmentId}`);
    await app.press(`id:money-unpaid-${appointmentId}`);

    await app.waitFor("id:money-sale-create");
    expect(app.texts()).toContain("Lucía Martín");
    await app.press("id:money-sale-create");

    const created = posted(calls, "/admin/commerce/checkouts");
    expect(created.length).toBe(1);
    expect(created[0]?.body).toMatchObject({
      appointmentId,
      currency: "EUR",
      lines: [],
      discountCents: 0,
      tipCents: 0,
    });
    expect(String(created[0]?.body.idempotencyKey)).toMatch(/^[A-Za-z0-9_-]{8,100}$/);

    await app.waitFor("id:money-tender-given");
    await app.type("id:money-tender-given", "50");
    await app.waitFor("id:money-tender-change");
    expect(app.texts()).toContain("25,00 €");

    app.onDialog((dialog) => {
      expect(dialog.title).toBe("¿Cobrar 25,00 €?");
      expect(dialog.message).toContain("Devuelve 25,00 € de cambio");
      return "Cobrar";
    });
    await app.press("id:money-tender-pay");
    await app.waitFor("id:money-change-due");

    const paid = posted(calls, `/checkouts/${receiptId}/payments`);
    expect(paid.length).toBe(1);
    expect(paid[0]?.body).toMatchObject({ method: "cash", amountCents: 2500 });
    expect("giftCardCode" in (paid[0]?.body ?? {})).toBe(false);
    expect(String(paid[0]?.body.idempotencyKey)).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
    await app.waitFor("text:Pagado");
  });

  test("refunds part of a cash payment after confirming", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls, paidReceipt);
    await app.press("id:open-receipts");
    await app.waitFor(`id:money-receipt-${receiptId}`);
    await app.press(`id:money-receipt-${receiptId}`);
    await app.waitFor(`id:money-refund-${paymentId}`);
    await app.press(`id:money-refund-${paymentId}`);

    await app.waitFor("id:money-refund-amount");
    await app.clear("id:money-refund-amount");
    await app.type("id:money-refund-amount", "10");
    await app.type("id:money-refund-reason", "Esmalte saltado");

    const asked: string[] = [];
    app.onDialog((dialog) => {
      asked.push(dialog.title ?? "");
      return "Devolver";
    });
    await app.press("id:money-refund-submit");
    await app.waitFor("text:Devuelto en parte");

    expect(asked).toEqual(["¿Devolver 10,00 €?"]);
    const refunds = posted(calls, `/payments/${paymentId}/refunds`);
    expect(refunds.length).toBe(1);
    expect(refunds[0]?.body).toMatchObject({ amountCents: 1000, reason: "Esmalte saltado" });
    expect(String(refunds[0]?.body.idempotencyKey)).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
  });

  test("opens the register, puts cash in and closes it with the difference", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-register");
    await app.waitFor("id:money-register-float");
    await app.type("id:money-register-float", "100");
    await app.press("id:money-register-open");
    await app.waitFor("id:money-register-expected");

    const opened = posted(calls, "/admin/commerce/cash-sessions");
    expect(opened.length).toBe(1);
    expect(opened[0]?.body).toMatchObject({ openingCents: 10000 });
    expect(String(opened[0]?.body.sessionId)).toMatch(/^[0-9a-f-]{36}$/);

    await app.press("id:money-register-move");
    await app.waitFor("id:money-register-move-amount");
    await app.press("text:Entrada");
    await app.type("id:money-register-move-amount", "20");
    await app.type("id:money-register-move-reason", "Cambio");
    app.onDialog(() => "Registrar");
    await app.press("id:money-register-move-save");
    await app.waitFor("text:120,00 €");

    const moved = posted(calls, "/cash-sessions/adjust");
    expect(moved.length).toBe(1);
    expect(moved[0]?.body).toMatchObject({
      sessionId,
      kind: "deposit",
      amountCents: 2000,
      reason: "Cambio",
    });

    await app.type("id:money-register-counted", "115");
    await app.waitFor("id:money-register-difference");
    expect(app.texts()).toContain("−5,00 €");
    app.onDialog((dialog) => {
      expect(dialog.message).toContain("Descuadre: −5,00 €");
      return "Cerrar caja";
    });
    await app.press("id:money-register-close");
    await app.waitFor("id:money-register-last-difference");

    const closed = posted(calls, `/cash-sessions/${sessionId}/close`);
    expect(closed.length).toBe(1);
    expect(closed[0]?.body).toEqual({ countedCents: 11500, reviewedExpectedCents: 12000 });
  });

  test("a charge whose answer was lost retries with the same key, unchanged", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls, openReceipt, {
      [`POST ${api}/admin/commerce/checkouts/${receiptId}/payments`]: [
        { status: 502, body: "Bad Gateway" },
      ],
    });
    await app.press("id:open-receipts");
    await app.waitFor(`id:money-receipt-${receiptId}`);
    await app.press(`id:money-receipt-${receiptId}`);
    await app.waitFor("id:money-tender-pay");
    app.onDialog(() => "Cobrar");
    await app.press("id:money-tender-pay");
    await app.waitFor("text:Comprobar si se registró");
    expect(app.texts()).toContain(
      "No hemos podido confirmar si se ha registrado. Reinténtalo (no se repetirá) o comprueba si ya consta.",
    );
    expect(app.enabled("id:money-tender-amount")).toBe(false);

    await app.press("id:money-tender-pay");
    await app.waitFor("text:Pagado");
    const paid = posted(calls, `/checkouts/${receiptId}/payments`);
    expect(paid.length).toBe(2);
    expect(paid[1]?.body).toEqual(paid[0]?.body);
  });

  test("a refund with an unreadable answer reopens read-only with the same key", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls, paidReceipt, {
      [`POST ${api}/admin/commerce/payments/${paymentId}/refunds`]: [{ status: 201, body: {} }],
    });
    await app.press("id:open-receipts");
    await app.waitFor(`id:money-receipt-${receiptId}`);
    await app.press(`id:money-receipt-${receiptId}`);
    await app.waitFor(`id:money-refund-${paymentId}`);
    await app.press(`id:money-refund-${paymentId}`);
    await app.waitFor("id:money-refund-amount");
    await app.clear("id:money-refund-amount");
    await app.type("id:money-refund-amount", "10");
    await app.type("id:money-refund-reason", "Esmalte saltado");
    app.onDialog(() => "Devolver");
    await app.press("id:money-refund-submit");
    await app.waitFor("id:money-refund-check");

    // Closing the sheet and opening it again resumes the same refund, not a new one.
    await app.back();
    await app.waitUntil(() => app.count("id:money-refund-amount") === 0);
    await app.press(`id:money-refund-${paymentId}`);
    await app.waitFor("id:money-refund-check");
    expect(app.value("id:money-refund-amount")).toBe("10,00");
    expect(app.value("id:money-refund-reason")).toBe("Esmalte saltado");
    expect(app.enabled("id:money-refund-reason")).toBe(false);

    await app.press("id:money-refund-submit");
    await app.waitFor("text:Devuelto en parte");
    const refunds = posted(calls, `/payments/${paymentId}/refunds`);
    expect(refunds.length).toBe(2);
    expect(refunds[1]?.body).toEqual(refunds[0]?.body);
  });

  test("a clear refusal after an uncertain create starts a new attempt", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls, null, {
      [`POST ${api}/admin/commerce/checkouts`]: [
        { status: 504, body: "Gateway Timeout" },
        { status: 422, body: { error: { code: "validation_error", message: "Nope" } } },
      ],
    });
    await app.press("id:open-unpaid");
    await app.waitFor(`id:money-unpaid-${appointmentId}`);
    await app.press(`id:money-unpaid-${appointmentId}`);
    await app.waitFor("id:money-sale-create");
    await app.press("id:money-sale-create");
    await app.waitFor("text:Reintentar con el mismo ticket");
    await app.press("id:money-sale-create");
    await app.waitFor("text:Crear ticket");
    await app.press("id:money-sale-create");
    await app.waitFor("id:money-tender-pay");

    const keys = posted(calls, "/admin/commerce/checkouts").map((call) => call.body.idempotencyKey);
    expect(keys.length).toBe(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
  });

  test("checking a lost cash movement that never arrived unlocks the form", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls, null, {
      [`POST ${api}/admin/commerce/cash-sessions/adjust`]: [{ error: "connection reset" }],
    });
    await app.press("id:open-register");
    await app.waitFor("id:money-register-float");
    await app.type("id:money-register-float", "100");
    await app.press("id:money-register-open");
    await app.waitFor("id:money-register-move");
    await app.press("id:money-register-move");
    await app.waitFor("id:money-register-move-amount");
    await app.type("id:money-register-move-amount", "20");
    await app.type("id:money-register-move-reason", "Banco");
    app.onDialog(() => "Registrar");
    await app.press("id:money-register-move-save");
    await app.waitFor("id:money-register-move-check");
    expect(app.enabled("id:money-register-move-amount")).toBe(false);

    await app.press("id:money-register-move-check");
    await app.waitFor("text:No llegó a registrarse. Puedes cambiarlo o volver a intentarlo.");
    expect(app.enabled("id:money-register-move-amount")).toBe(true);
    await app.press("id:money-register-move-save");
    await app.waitUntil(() => app.count("id:money-register-move-amount") === 0);
    const moved = posted(calls, "/cash-sessions/adjust");
    expect(moved.length).toBe(2);
    expect(moved[1]?.body.idempotencyKey).not.toBe(moved[0]?.body.idempotencyKey);
  });
});
