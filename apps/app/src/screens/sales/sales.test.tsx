import { describe, expect, open, test } from "nsh/test";

const server = "https://salon.example.com";
const api = `${server}/api`;
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const clientId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const receiptId = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
const giftId = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const passId = "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f";
const periodId = "4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a";
const planId = "6f7a8b9c-0d1e-4f2a-9b3c-5d6e7f8a9b0c";
const serviceId = "7a8b9c0d-1e2f-4a3b-8c4d-6e7f8a9b0c1d";
const cardId = "8b9c0d1e-2f3a-4b4c-9d5e-7f8a9b0c1d2e";
const at = "2026-12-01T10:00:00.000Z";

const receipt = {
  id: receiptId,
  appointmentId: null,
  clientId,
  staffId,
  currency: "EUR",
  status: "open",
  subtotalCents: 5000,
  discountCents: 0,
  tipCents: 0,
  taxCents: 0,
  totalCents: 5000,
  paidCents: 0,
  refundedCents: 0,
  fulfilledAt: null,
  overpaidCents: 0,
  balanceCents: 5000,
  canRefund: true,
  lines: [
    {
      id: "9c0d1e2f-3a4b-4c5d-8e6f-8a9b0c1d2e3f",
      kind: "custom",
      description: "Tarjeta regalo",
      quantity: 1,
      unitAmountCents: 5000,
      taxBasisPoints: 0,
    },
  ],
  payments: [],
  refunds: [],
  createdAt: at,
};
const gift = {
  id: giftId,
  label: "Cumpleaños de Ana",
  buyerClientId: null,
  checkoutId: receiptId,
  amountCents: 5000,
  balanceCents: 3000,
  reservedCents: 0,
  availableCents: 3000,
  currency: "EUR",
  status: "active",
  codeLast4: "AB12",
  codeRevision: "r1",
  expiresAt: null,
  version: 3,
  createdAt: at,
};
const plan = {
  id: planId,
  name: "Bono 5 manicuras",
  description: null,
  kind: "package",
  priceCents: 10000,
  taxBasisPoints: 2100,
  includedUses: 5,
  discountBasisPoints: 0,
  serviceIds: [serviceId],
  validityDays: 180,
  periodMonths: null,
  active: true,
  currency: "EUR",
  version: 2,
  createdAt: at,
  updatedAt: at,
};
const period = {
  id: periodId,
  contractId: passId,
  index: 0,
  checkoutId: receiptId,
  status: "active",
  priceCents: 4000,
  startsAt: "2026-12-01T00:00:00.000Z",
  endsAt: "2027-01-01T00:00:00.000Z",
  availableUses: 3,
  usedUses: 1,
  heldUses: 0,
  returnedUses: 0,
  remainingAllocationCents: 3000,
  version: 1,
};
const membership = {
  clientName: "Lucía Martín",
  id: passId,
  planId,
  clientId,
  kind: "membership",
  name: "Cuota mensual",
  priceCents: 4000,
  currency: "EUR",
  includedUses: 4,
  discountBasisPoints: 1000,
  serviceIds: [serviceId],
  periodMonths: 1,
  validityDays: null,
  timezone: "Europe/Madrid",
  status: "active",
  renewalMode: "manual",
  autoPayReady: false,
  cancelAtPeriodEnd: false,
  version: 4,
  periods: [period],
  createdAt: at,
};
const client = {
  id: clientId,
  name: "Lucía Martín",
  phone: "+34600111222",
  email: null,
  notes: null,
  createdAt: at,
  updatedAt: at,
  appointmentCount: 3,
  lastVisitAt: at,
};
const policy = {
  enabled: true,
  earnEveryCents: 1000,
  pointsPerStep: 1,
  redeemValueCents: 10,
  maximumDiscountBasisPoints: 5000,
  expiryDays: 365,
  version: 3,
};
const stampTerms = {
  enabled: true,
  name: "Tarjeta de sellos",
  appearance: "rose",
  goal: 8,
  welcomeStamps: 1,
  qualifyingServiceIds: [],
  minimumSpendCents: 0,
  stampExpiryDays: 365,
  expiryFrom: "activity",
  rewardExpiryDays: 90,
  automaticIssue: false,
  awardOn: "checkout",
  terms: "",
  reward: { name: "Manicura gratis", kind: "other", targetId: null, discountBasisPoints: null },
};
const stampCard = {
  id: cardId,
  version: 2,
  programVersion: 5,
  program: stampTerms,
  stamps: 8,
  state: "completed",
  needsReview: false,
  createdAt: at,
  stampExpiresAt: null,
  rewardExpiresAt: "2027-03-01T00:00:00.000Z",
  completedAt: at,
  rewardIssuedAt: null,
  redeemedAt: null,
};
const page = (total: number) => ({ page: 1, pageSize: 25, total });

type Request = { method: string; url: string; body?: string | null };

function network(options: { stampCards?: unknown[] } = {}) {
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
    [`GET ${api}/admin/clients?*`]: { body: { ...page(1), clients: [client] } },
    [`GET ${api}/admin/commerce/checkouts/${receiptId}`]: { body: receipt },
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
    // Gift cards
    [`GET ${api}/admin/gift-cards?*`]: { body: { cards: [gift], pagination: page(1) } },
    [`GET ${api}/admin/gift-cards/${giftId}`]: { body: gift },
    [`GET ${api}/admin/gift-cards/${giftId}/movements*`]: {
      body: {
        movements: [
          {
            id: "0d1e2f3a-4b5c-4d6e-9f7a-9b0c1d2e3f4a",
            kind: "redemption",
            amountCents: -2000,
            createdAt: at,
          },
        ],
        pagination: page(1),
      },
    },
    [`POST ${api}/admin/gift-cards`]: (request: Request) => ({
      status: 201,
      body: {
        card: { ...gift, ...JSON.parse(request.body ?? "{}"), status: "pending" },
        checkout: receipt,
      },
    }),
    [`PATCH ${api}/admin/gift-cards/${giftId}/expiry`]: (request: Request) => ({
      body: { ...gift, ...JSON.parse(request.body ?? "{}"), version: 4 },
    }),
    // Passes
    [`GET ${api}/admin/passes?*`]: { body: { passes: [membership], pagination: page(1) } },
    [`GET ${api}/admin/passes/${passId}`]: { body: membership },
    [`GET ${api}/admin/passes/${passId}/periods*`]: {
      body: { periods: [period], pagination: page(1) },
    },
    [`POST ${api}/admin/passes/${passId}/cancel`]: {
      body: { ...membership, cancelAtPeriodEnd: true, version: 5 },
    },
    [`POST ${api}/admin/passes`]: {
      status: 201,
      body: {
        pass: { ...membership, kind: "package", status: "pending" },
        period: { ...period, status: "pending" },
        checkout: receipt,
      },
    },
    [`GET ${api}/benefit-plans`]: { body: { plans: [plan] } },
    [`GET ${api}/admin/benefit-plans`]: { body: { plans: [plan] } },
    [`POST ${api}/admin/benefit-plans`]: (request: Request) => {
      const { idempotencyKey: _key, ...terms } = JSON.parse(request.body ?? "{}");
      return { status: 201, body: { ...plan, ...terms, id: planId, version: 1 } };
    },
    [`GET ${api}/admin/services`]: {
      body: {
        services: [
          {
            id: serviceId,
            name: "Manicura semipermanente",
            description: null,
            durationMinutes: 60,
            bufferMinutes: 0,
            priceCents: 2500,
            currency: "EUR",
            active: true,
            staffIds: [staffId],
          },
        ],
      },
    },
    // Rewards
    [`GET ${api}/admin/rewards/policy/reviewed`]: { body: { ...policy, generation: "g1" } },
    [`PUT ${api}/admin/rewards/policy/reviewed`]: (request: Request) => ({
      body: { ...JSON.parse(request.body ?? "{}"), version: 4, generation: "g1" },
    }),
    [`GET ${api}/admin/rewards/stamps/program`]: {
      body: { version: 5, generation: "g1", program: stampTerms },
    },
    [`GET ${api}/admin/rewards/clients/${clientId}*`]: {
      body: {
        policy,
        availablePoints: 120,
        balancePoints: 120,
        reservedPoints: 0,
        debtPoints: 0,
        expiringPoints: 0,
        movements: [
          {
            id: "1e2f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b",
            kind: "earn",
            points: 120,
            checkoutId: null,
            createdAt: at,
          },
        ],
        pagination: page(1),
        generation: "g1",
        canAdjust: true,
      },
    },
    [`POST ${api}/admin/rewards/clients/${clientId}/adjustments`]: {
      status: 201,
      body: { id: "2f3a4b5c-6d7e-4f8a-9b0c-1d2e3f4a5b6c", points: -20 },
    },
    [`GET ${api}/admin/rewards/stamps/clients/${clientId}`]: {
      body: {
        cards: options.stampCards ?? [stampCard],
        canEdit: true,
        generation: "g1",
        programVersion: 5,
        program: stampTerms,
      },
    },
    [`POST ${api}/admin/rewards/stamps/cards/${cardId}`]: {
      body: { ...stampCard, state: "issued", version: 3, rewardIssuedAt: at },
    },
    [`POST ${api}/admin/rewards/stamps/cards`]: {
      status: 201,
      body: { ...stampCard, stamps: 1, state: "active", completedAt: null },
    },
  };
}

async function openMore(options: { stampCards?: unknown[] } = {}) {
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
    network: network(options),
    modules: {
      "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
      "nsh-extra": { "Push.available": () => false },
    },
  });
  await app.waitFor("id:agenda");
  await app.press("role:tab[Más]");
  await app.waitFor("id:open-gift-cards");
  return app;
}

type App = Awaited<ReturnType<typeof openMore>>;

/** The bodies of the requests sent to `method` + a URL ending in `path`. */
function sent(app: App, method: string, path: string): Record<string, unknown>[] {
  return app
    .requests()
    .filter((r) => r.method === method && r.url.split("?")[0]?.endsWith(path))
    .map((r) => JSON.parse(r.body || "{}") as Record<string, unknown>);
}

const KEY = /^[A-Za-z0-9_-]{8,100}$/;

async function pickClient(app: App, prefix: string) {
  await app.type(`id:${prefix}-search`, "Lucía");
  await app.clock?.runFor(400);
  await app.waitFor(`id:${prefix}-${clientId}`);
  await app.press(`id:${prefix}-${clientId}`);
}

describe("sales", () => {
  test("sells a gift card and opens its receipt to charge it", async () => {
    const app = await openMore();
    await app.press("id:open-gift-cards");
    await app.waitFor(`id:gift-${giftId}`);
    expect(app.texts()).toContain("Cumpleaños de Ana");

    await app.press("id:gift-new");
    await app.waitFor("id:gift-amount");
    await app.type("id:gift-amount", "50");
    await app.type("id:gift-label", "Regalo de Marta");
    await app.type("id:gift-recipient", "Marta");
    await app.type("id:gift-message", "¡Felicidades!");
    await app.press("id:gift-sell");
    await app.waitFor("id:money-receipt");

    const bodies = sent(app, "POST", "/admin/gift-cards");
    expect(bodies.length).toBe(1);
    expect(bodies[0]).toMatchObject({
      amountCents: 5000,
      label: "Regalo de Marta",
      dedication: { recipientName: "Marta", message: "¡Felicidades!" },
      expiresAt: null,
    });
    expect("purchasePriceCents" in (bodies[0] ?? {})).toBe(false);
    expect(String(bodies[0]?.idempotencyKey)).toMatch(KEY);
  });

  test("refuses a gift card without a valid amount", async () => {
    const app = await openMore();
    await app.press("id:open-gift-cards");
    await app.waitFor("id:gift-new");
    await app.press("id:gift-new");
    await app.waitFor("id:gift-amount");
    await app.type("id:gift-amount", "abc");
    await app.press("id:gift-sell");
    await app.waitFor("text:Escribe el valor de la tarjeta, p. ej. 50,00.");
    expect(sent(app, "POST", "/admin/gift-cards").length).toBe(0);
  });

  test("shows a gift card's balance and changes its expiry with a reason", async () => {
    const app = await openMore();
    await app.press("id:open-gift-cards");
    await app.waitFor(`id:gift-${giftId}`);
    await app.press(`id:gift-${giftId}`);
    await app.waitFor("id:gift-available");
    expect(app.texts()).toContain("30,00\u00a0€");
    expect(app.texts()).toContain("Usada");

    await app.press("id:gift-change-expiry");
    await app.waitFor("id:gift-expiry-form-reason");
    await app.press("id:gift-expiry-form-expiry-1y");
    await app.type("id:gift-expiry-form-reason", "Ampliada por cortesía");
    await app.press("id:gift-expiry-form-save");
    await app.waitFor("text:Caducidad cambiada.");

    const bodies = sent(app, "PATCH", `/admin/gift-cards/${giftId}/expiry`);
    expect(bodies.length).toBe(1);
    expect(bodies[0]).toMatchObject({ reason: "Ampliada por cortesía", version: 3 });
    // A year from 9 Dec 2026 is the end of 9 Dec 2027 in Madrid.
    expect(bodies[0]?.expiresAt).toBe("2027-12-09T23:00:00.000Z");
  });

  test("sells a pass to a client and opens its receipt", async () => {
    const app = await openMore();
    await app.press("id:open-passes");
    await app.waitFor(`id:pass-${passId}`);
    expect(app.texts()).toContain("Lucía Martín");

    await app.press("id:pass-new");
    await app.waitFor("id:pass-client-search");
    await pickClient(app, "pass-client");
    await app.waitFor(`id:sell-plan-${planId}`);
    await app.press(`id:sell-plan-${planId}`);
    await app.waitFor("text:Vender por 100,00\u00a0€");
    await app.press("id:pass-sell");
    await app.waitFor("id:money-receipt");

    const bodies = sent(app, "POST", "/admin/passes");
    expect(bodies.length).toBe(1);
    expect(bodies[0]).toMatchObject({
      planId,
      planVersion: 2,
      clientId,
      renewalMode: "manual",
      acceptRecurring: false,
    });
    expect(String(bodies[0]?.idempotencyKey)).toMatch(KEY);
  });

  test("cancels a membership after confirming, with a reason", async () => {
    const app = await openMore();
    await app.press("id:open-passes");
    await app.waitFor(`id:pass-${passId}`);
    await app.press(`id:pass-${passId}`);
    await app.waitFor("id:pass-left");
    expect(app.texts()).toContain("3");

    await app.press("id:pass-cancel");
    await app.waitFor("id:pass-cancel-reason");
    await app.type("id:pass-cancel-reason", "Se muda");
    const asked: string[] = [];
    app.onDialog((dialog) => {
      asked.push(dialog.title ?? "");
      return "Cancelar cuota";
    });
    await app.press("id:pass-cancel-save");
    await app.waitFor("text:Cuota cancelada.");

    expect(asked).toEqual(["¿Cancelar esta cuota?"]);
    const bodies = sent(app, "POST", `/admin/passes/${passId}/cancel`);
    expect(bodies).toEqual([{ version: 4, reason: "Se muda" }]);
  });

  test("creates a pass plan in the catalogue", async () => {
    const app = await openMore();
    await app.press("id:open-passes");
    await app.waitFor("text:Catálogo");
    await app.press("text:Catálogo");
    await app.waitFor(`id:plan-${planId}`);
    await app.press("id:pass-new");
    await app.waitFor("id:plan-name");
    await app.type("id:plan-name", "Bono 10 pestañas");
    await app.type("id:plan-price", "180,50");
    await app.clear("id:plan-uses");
    await app.type("id:plan-uses", "10");
    await app.type("id:plan-days", "365");
    await app.waitFor(`id:plan-service-${serviceId}`);
    await app.press("id:plan-save");
    await app.waitFor("text:Elige al menos un servicio.");
    expect(sent(app, "POST", "/admin/benefit-plans").length).toBe(0);

    await app.press(`id:plan-service-${serviceId}`);
    await app.press("id:plan-save");
    await app.waitFor(`id:plan-${planId}`);

    const bodies = sent(app, "POST", "/admin/benefit-plans");
    expect(bodies.length).toBe(1);
    expect(bodies[0]).toMatchObject({
      name: "Bono 10 pestañas",
      kind: "package",
      priceCents: 18050,
      includedUses: 10,
      taxBasisPoints: 2100,
      discountBasisPoints: 0,
      serviceIds: [serviceId],
      validityDays: 365,
      periodMonths: null,
      active: true,
    });
    expect(String(bodies[0]?.idempotencyKey)).toMatch(KEY);
  });

  test("creates a package with visits per service and a private note", async () => {
    const app = await openMore();
    await app.press("id:open-passes");
    await app.waitFor("text:Catálogo");
    await app.press("text:Catálogo");
    await app.waitFor(`id:plan-${planId}`);
    await app.press("id:pass-new");
    await app.waitFor("id:plan-name");
    await app.type("id:plan-name", "Bono manicura");
    await app.type("id:plan-price", "100");
    await app.type("id:plan-note", "Solo con cita de mañana");
    await app.waitFor(`id:plan-service-${serviceId}`);
    await app.press(`id:plan-service-${serviceId}`);
    await app.press("id:plan-per-service");
    await app.waitFor(`id:plan-line-${serviceId}`);
    await app.clear(`id:plan-line-${serviceId}`);
    await app.type(`id:plan-line-${serviceId}`, "4");
    await app.press("id:plan-save");
    await app.waitFor(`id:plan-${planId}`);

    const bodies = sent(app, "POST", "/admin/benefit-plans");
    expect(bodies.length).toBe(1);
    expect(bodies[0]).toMatchObject({
      includedUses: 4,
      lines: [{ serviceIds: [serviceId], uses: 4 }],
      internalNote: "Solo con cita de mañana",
    });
  });

  test("adjusts a client's points and issues the stamp card's reward", async () => {
    const app = await openMore();
    await app.press("id:open-rewards");
    await app.waitFor("id:rewards-client-search");
    await pickClient(app, "rewards-client");
    await app.waitFor("id:points-available");
    expect(app.texts()).toContain("120");
    expect(app.texts()).toContain("8 de 8 sellos");

    await app.press("id:points-adjust");
    await app.waitFor("id:adjust-points");
    await app.press("text:Restar");
    await app.type("id:adjust-points", "20");
    await app.type("id:adjust-reason", "Error");
    await app.press("id:adjust-save");
    await app.waitFor("text:Escribe un motivo de al menos 8 caracteres.");
    await app.clear("id:adjust-reason");
    await app.type("id:adjust-reason", "Puntos sumados por error");
    app.onDialog(() => "Ajustar puntos");
    await app.press("id:adjust-save");
    await app.waitFor("text:20 puntos restados.");

    const adjusted = sent(app, "POST", `/admin/rewards/clients/${clientId}/adjustments`);
    expect(adjusted.length).toBe(1);
    expect(adjusted[0]).toMatchObject({ points: -20, reason: "Puntos sumados por error" });
    expect(String(adjusted[0]?.idempotencyKey)).toMatch(KEY);

    app.onDialog(() => "Entregar premio");
    await app.press(`id:stamps-issue_reward-${cardId}`);
    await app.waitFor("text:Premio listo para canjear.");
    const changed = sent(app, "POST", `/admin/rewards/stamps/cards/${cardId}`);
    expect(changed.length).toBe(1);
    expect(changed[0]).toMatchObject({ type: "issue_reward", version: 2, generation: "g1" });
    expect(String(changed[0]?.idempotencyKey)).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("gives a client a stamp card", async () => {
    const app = await openMore({ stampCards: [] });
    await app.press("id:open-rewards");
    await app.waitFor("id:rewards-client-search");
    await pickClient(app, "rewards-client");
    await app.waitFor("id:stamps-issue");
    await app.press("id:stamps-issue");
    await app.waitFor("id:stamp-count");
    expect(app.value("id:stamp-count")).toBe("1");
    await app.press("id:stamp-save");
    await app.waitFor("text:Tarjeta entregada.");

    const bodies = sent(app, "POST", "/admin/rewards/stamps/cards");
    expect(bodies.length).toBe(1);
    expect(bodies[0]).toMatchObject({
      clientId,
      programVersion: 5,
      initialStamps: 1,
      generation: "g1",
    });
    expect("expiresAt" in (bodies[0] ?? {})).toBe(false);
  });

  test("the owner edits how points are earned", async () => {
    const app = await openMore();
    await app.press("id:open-rewards");
    await app.waitFor("id:rewards-edit-policy");
    expect(app.texts()).toContain("Puntos por cada 10,00\u00a0€: 1");
    await app.press("id:rewards-edit-policy");
    await app.waitFor("id:policy-points");
    await app.clear("id:policy-points");
    await app.type("id:policy-points", "2");
    await app.press("id:policy-save");
    await app.waitFor("text:Programa de puntos guardado.");

    const saves = app
      .requests()
      .filter((r) => r.method === "PUT" && r.url.endsWith("/admin/rewards/policy/reviewed"));
    expect(saves.length).toBe(1);
    expect(JSON.parse(saves[0]?.body || "{}")).toEqual({ ...policy, pointsPerStep: 2 });
    const headers = saves[0]?.headers as unknown;
    const generation = Array.isArray(headers)
      ? (headers as [string, string][]).find(
          ([name]) => name.toLowerCase() === "x-citame-generation",
        )?.[1]
      : (headers as Record<string, string>)["x-citame-generation"];
    expect(generation).toBe("g1");
  });
});
