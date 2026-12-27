import { describe, expect, open, test } from "nsh/test";

const server = "https://salon.example.com";
const api = `${server}/api`;
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const reviewId = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const appointmentId = "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a";
const productId = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
const movementId = "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c";

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown>;
}
type Request = { url: string; body?: string | null };

function summary(from: string, to: string, revenueCents: number, appointments: number) {
  const slice = {
    appointments,
    byStatus: { booked: 0, completed: appointments - 2, cancelled: 1, no_show: 1 },
    revenueCents,
  };
  return {
    from,
    to,
    timezone: "Europe/Madrid",
    currency: "EUR",
    staffId: null,
    businessOverview: {
      visitingClients: 30,
      occupancyRate: 0.72,
      netCollectedCents: revenueCents - 5000,
      lowStockProducts: 2,
    },
    totals: { ...slice, noShowRate: 0.05 },
    series: [
      { ...slice, date: from, revenueCents: Math.round(revenueCents / 2) },
      { ...slice, date: to, revenueCents: revenueCents - Math.round(revenueCents / 2) },
    ],
    topServices: [
      { serviceId: null, name: "Manicura semipermanente", count: 20, revenueCents: 50000 },
    ],
    perStaff: [{ ...slice, staffId, displayName: "Eva", noShowRate: 0.05 }],
  };
}

const review = {
  id: reviewId,
  appointmentId,
  publicName: "Lucía M.",
  rating: 5,
  body: "Me encantó el resultado.",
  shareServices: true,
  allowSocialUse: false,
  socialPermissionVersion: null,
  services: [{ id: null, name: "Manicura semipermanente" }],
  status: "published",
  moderationReason: null,
  reply: null as string | null,
  version: 3,
  sourceEligible: true,
  createdAt: "2026-12-05T10:00:00.000Z",
  updatedAt: "2026-12-05T10:00:00.000Z",
};

const product = {
  id: productId,
  name: "Esmalte rojo",
  sku: "ESM-001",
  barcode: null,
  description: null,
  brand: "OPI",
  priceCents: 1200,
  currency: "EUR",
  costCents: 500,
  taxBasisPoints: 2100,
  unitLabel: "unidad",
  canManage: true,
  inventoryGeneration: "gen1",
  storageLocation: null,
  active: true,
  stockOnHand: 5,
  stockReserved: 0,
  available: 5,
  lowStockThreshold: 3,
  lowStock: false,
  version: 7,
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

/** The theme the account has saved, as `/me` reports it. */
let accountTheme: string | undefined;

function network(calls: Call[]) {
  let current = { ...review };
  let automaticHours: number | null = null;
  let stock = { ...product };
  const record = (method: string, request: Request) =>
    calls.push({ method, url: request.url, body: JSON.parse(request.body || "{}") });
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
        ...(accountTheme ? { themeId: accountTheme } : {}),
      },
    },
    [`PUT ${api}/me/appearance`]: (request: Request) => {
      record("PUT", request);
      return { body: JSON.parse(request.body || "{}") };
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
    [`GET ${api}/admin/reports/summary*`]: (request: Request) => {
      record("GET", request);
      return {
        body: request.url.includes("from=2026-12-01")
          ? summary("2026-12-01", "2026-12-31", 1234500, 52)
          : summary("2026-11-01", "2026-11-30", 987600, 40),
      };
    },
    [`GET ${api}/admin/reports/trend*`]: (request: Request) => {
      record("GET", request);
      return {
        body: {
          timezone: "Europe/Madrid",
          months: Array.from({ length: 12 }, (_, i) => ({
            month: i < 11 ? `2026-${String(i + 1).padStart(2, "0")}` : "2026-12",
            appointments: 30 + i,
            completed: 28 + i,
            netCollectedCents: 500000 + i * 10000,
          })).map((m, i) => (i === 0 ? { ...m, month: "2026-01" } : m)),
          forecast: {
            month: "2026-12",
            appointments: 60,
            netCollectedCents: 1500000,
            bookedValueCents: 400000,
            pendingPriceAppointments: 0,
          },
        },
      };
    },
    [`GET ${api}/admin/reports/fiscal*`]: {
      body: {
        from: "2026-12-01",
        to: "2026-12-31",
        timezone: "Europe/Madrid",
        source: "none",
        rates: [],
        byKind: [],
        totals: { baseCents: 0, taxCents: 0, totalCents: 0, documents: 0 },
        replacements: 0,
      },
    },
    [`GET ${api}/admin/reports/staff-methods*`]: (request: Request) => {
      record("GET", request);
      return {
        body: {
          from: "2026-12-01",
          to: "2026-12-31",
          totalCents: 13000,
          methods: [
            { method: "cash", methodLabel: null, netCents: 8000 },
            { method: "external_other", methodLabel: "Bizum", netCents: 5000 },
          ],
          rows: [
            { staffId, displayName: "Eva", totalCents: 9000, netCents: [4000, 5000] },
            { staffId: null, displayName: null, totalCents: 4000, netCents: [4000, 0] },
          ],
        },
      };
    },
    [`GET ${api}/admin/reports/clients*`]: (request: Request) => ({
      body: {
        from: "2026-12-01",
        to: "2026-12-31",
        totals: request.url.includes("from=2026-12-01")
          ? { newClients: 8, returningClients: 22 }
          : { newClients: 4, returningClients: 20 },
        rows: [],
      },
    }),
    [`GET ${api}/admin/reviews/requests/automatic`]: () => ({
      body: { delayHours: automaticHours, emailEnabled: true },
    }),
    [`PUT ${api}/admin/reviews/requests/automatic`]: (request: Request) => {
      record("PUT", request);
      automaticHours = JSON.parse(request.body || "{}").delayHours;
      return { body: { delayHours: automaticHours, emailEnabled: true } };
    },
    [`GET ${api}/admin/reviews*`]: (request: Request) => ({
      body: {
        reviews: request.url.includes("status=pending") ? [] : [current],
        nextBefore: null,
      },
    }),
    [`PUT ${api}/admin/reviews/${reviewId}/reply`]: (request: Request) => {
      record("PUT", request);
      const body = JSON.parse(request.body || "{}");
      current = { ...current, reply: body.reply, version: current.version + 1 };
      return { body: current };
    },
    [`GET ${api}/admin/inventory/*`]: (request: Request) => {
      const path = request.url.slice(`${api}/admin/inventory/`.length).split("?")[0];
      if (path === "products/report")
        return {
          body: { products: 1, onHand: stock.stockOnHand, reserved: 0, lowStockProducts: 0 },
        };
      if (path === "products")
        return { body: { products: [stock], pagination: { page: 1, pageSize: 30, total: 1 } } };
      if (path === `products/${productId}`) return { body: stock };
      if (path === `products/${productId}/movements`)
        return {
          body: {
            movements: [
              {
                id: movementId,
                productId,
                kind: "receive",
                quantityDelta: 5,
                reason: "Pedido inicial",
                checkoutLineId: null,
                createdAt: "2026-12-01T10:00:00.000Z",
              },
            ],
            pagination: { page: 1, pageSize: 25, total: 1 },
            inventoryGeneration: "gen1",
          },
        };
      return { status: 404, body: { error: { code: "not_found", message: "No" } } };
    },
    [`POST ${api}/admin/inventory/products`]: (request: Request) => {
      record("POST", request);
      const body = JSON.parse(request.body || "{}");
      stock = {
        ...product,
        ...body,
        id: productId,
        sku: body.sku ?? "AUTO-1",
        stockOnHand: body.openingStock ?? 0,
        available: body.openingStock ?? 0,
        version: 1,
      };
      return { status: 201, body: stock };
    },
    [`PATCH ${api}/admin/inventory/products/${productId}`]: (request: Request) => {
      record("PATCH", request);
      const body = JSON.parse(request.body || "{}");
      if (body.version !== stock.version)
        return { status: 409, body: { error: { code: "version_conflict", message: "Changed" } } };
      stock = { ...stock, ...body, version: stock.version + 1 };
      return { body: stock };
    },
    [`POST ${api}/admin/inventory/products/${productId}/movements`]: (request: Request) => {
      record("POST", request);
      const body = JSON.parse(request.body || "{}");
      if (body.version !== stock.version)
        return { status: 409, body: { error: { code: "version_conflict", message: "Changed" } } };
      const onHand = stock.stockOnHand - Number(body.quantity);
      stock = {
        ...stock,
        stockOnHand: onHand,
        available: onHand,
        lowStock: onHand <= stock.lowStockThreshold,
        version: stock.version + 1,
      };
      return { status: 201, body: stock };
    },
  };
}

async function openMore(calls: Call[]) {
  const app = await open("../../../App.tsx", {
    locale: "es-ES",
    platform: "macos" as const,
    width: 1100,
    height: 900,
    clock: { time: new Date("2026-12-09T11:00:00Z") },
    storage: {
      "citame.account": JSON.stringify({
        server,
        deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
      }),
    },
    network: network(calls),
    modules: {
      "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
      "nsh-extra": { "Push.available": () => false },
    },
  });
  await app.waitFor("id:agenda");
  await app.press("role:tab[Más]");
  await app.waitFor("id:open-reports");
  return app;
}

describe("business", () => {
  test("the overview shows this month against the last one", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-reports");
    await app.waitFor("id:kpi-revenue");
    await app.waitFor("id:kpi-occupancy");

    const texts = app.texts();
    expect(texts).toContain("12.345,00\u00a0€");
    expect(texts).toContain("52");
    expect(texts).toContain("Comparado con 1 nov – 30 nov");
    // 12.345 € against 9.876 €: a quarter more.
    expect(texts.some((text) => text.startsWith("▲ 25"))).toBe(true);
    expect(texts).toContain("Manicura semipermanente");

    const summaries = calls.filter((call) => call.url.includes("/admin/reports/summary"));
    expect(summaries.some((call) => call.url.includes("from=2026-12-01&to=2026-12-31"))).toBe(true);
    expect(summaries.some((call) => call.url.includes("from=2026-11-01&to=2026-11-30"))).toBe(true);
    expect(summaries.every((call) => call.url.includes("businessOverview=1"))).toBe(true);

    // The twelve-month trend with the forecast for the current month.
    await app.waitFor("id:trend-forecast");
    expect(
      app
        .texts()
        .some((text) => text.startsWith("Previsión de dic 26: 60 citas y 15.000,00\u00a0€")),
    ).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/admin/reports/trend"))).toBe(true);

    await app.press("id:open-team-report");
    await app.waitFor("id:staff-chart");
    expect(app.texts()).toContain("Eva");
  });

  test("the income of each professional is split by payment method", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-finance");
    await app.waitFor("id:finance-tab-income");
    await app.press("id:finance-tab-income");
    await app.waitFor("id:finance-income-total");
    const texts = app.texts();
    expect(texts).toContain("130,00\u00a0€");
    expect(texts).toContain("Eva");
    expect(texts).toContain("Efectivo 40,00\u00a0€ · Bizum 50,00\u00a0€");
    // A method without income is left out of the professional's line.
    expect(texts).toContain("Sin profesional");
    expect(texts).toContain("Efectivo 40,00\u00a0€");
    expect(
      calls.some((call) =>
        call.url.includes("/admin/reports/staff-methods?from=2026-12-01&to=2026-12-31"),
      ),
    ).toBe(true);
  });

  test("replies to a published review with the version shown", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-reviews");
    await app.waitFor("text:No hay reseñas aquí");
    await app.press("text:Publicadas");
    await app.waitFor(`id:reply-${reviewId}`);
    await app.press(`id:reply-${reviewId}`);
    await app.waitFor("id:review-text");
    await app.type("id:review-text", "¡Gracias, Lucía! Te esperamos.");
    await app.press("id:review-save");
    await app.waitFor("text:Tu respuesta");

    const replies = calls.filter((call) => call.method === "PUT");
    expect(replies.length).toBe(1);
    expect(replies[0]?.url).toBe(`${api}/admin/reviews/${reviewId}/reply`);
    expect(replies[0]?.body).toEqual({ version: 3, reply: "¡Gracias, Lucía! Te esperamos." });
    expect(app.texts()).toContain("¡Gracias, Lucía! Te esperamos.");
  });

  test("switches automatic review emails on with the hours after the visit", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-reviews");
    await app.waitFor("id:reviews-automatic");
    await app.press("id:reviews-automatic");
    await app.waitFor("text:Pedir reseñas por correo");
    await app.press("id:reviews-automatic-24");
    const saves = () =>
      calls.filter((call) => call.url.endsWith("/admin/reviews/requests/automatic"));
    await app.waitUntil(() => saves().length === 1);
    await app.waitUntil(() => !app.texts().includes("Pedir reseñas por correo"));
    expect(saves().map((call) => call.body)).toEqual([{ delayHours: 24 }]);
  });

  test("a theme tile applies the theme and saves it to the account", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.waitFor("id:theme-bosque");
    expect(app.spanStyle("id:theme-prisma >> text:Prisma").fontFamily).toBe("DM Sans");
    expect(app.accessibility("id:theme-citame")?.selected).toBe(true);
    await app.press("id:theme-bosque");
    expect(app.accessibility("id:theme-bosque")?.selected).toBe(true);
    await app.waitUntil(() => calls.some((call) => call.url.endsWith("/me/appearance")));
    const saved = calls.filter((call) => call.url.endsWith("/me/appearance"));
    expect(saved.map((call) => call.body)).toEqual([{ themeId: "bosque" }]);
  });

  test("the theme saved to the account is the one shown", async () => {
    accountTheme = "ciruela";
    try {
      const calls: Call[] = [];
      const app = await openMore(calls);
      await app.waitFor("id:theme-ciruela");
      await app.waitUntil(() => app.accessibility("id:theme-ciruela")?.selected === true);
      expect(app.accessibility("id:theme-citame")?.selected).toBe(false);
      expect(calls.some((call) => call.url.endsWith("/me/appearance"))).toBe(false);
    } finally {
      accountTheme = undefined;
    }
  });

  test("search finds pages and products and opens what is chosen", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-search");
    await app.waitFor("id:search-input");
    await app.type("id:search-input", "inventa");
    await app.waitFor("id:search-place:business.inventory.title");
    await app.type("id:search-input", "esmalte");
    await app.waitFor(`id:search-product:${productId}`);
    expect(app.texts()).toContain("ESM-001");
    await app.press(`id:search-product:${productId}`);
    await app.waitFor("id:business-product");
  });

  test("creates a product with its opening stock and edits it with its version", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-inventory");
    await app.waitFor("id:new-product");
    await app.press("id:new-product");
    await app.waitFor("id:product-name");

    // Nothing is sent without a name.
    await app.press("id:product-save");
    await app.waitFor("text:Ponle un nombre.");
    expect(calls.filter((call) => call.method === "POST").length).toBe(0);

    await app.type("id:product-name", "Champú reparador");
    await app.type("id:product-price", "18,50");
    await app.type("id:product-cost", "7");
    await app.type("id:product-brand", "Kérastase");
    await app.clear("id:product-opening");
    await app.type("id:product-opening", "6");
    await app.press("id:product-save");
    await app.waitFor("id:product-edit");

    const created = calls.filter((call) => call.method === "POST");
    expect(created.length).toBe(1);
    expect(created[0]?.url).toBe(`${api}/admin/inventory/products`);
    expect(created[0]?.body).toMatchObject({
      name: "Champú reparador",
      priceCents: 1850,
      costCents: 700,
      brand: "Kérastase",
      openingStock: 6,
      lowStockThreshold: 0,
      resellable: true,
    });
    expect("taxBasisPoints" in (created[0]?.body ?? {})).toBe(false);
    expect("sku" in (created[0]?.body ?? {})).toBe(false);
    expect(String(created[0]?.body.idempotencyKey)).toMatch(/^[A-Za-z0-9_-]{8,100}$/);

    await app.press("id:product-edit");
    await app.waitFor("id:product-threshold");
    await app.clear("id:product-threshold");
    await app.type("id:product-threshold", "2");
    await app.press("id:product-active");
    await app.press("id:product-save");
    await app.waitFor("text:Producto guardado.");

    const edits = calls.filter((call) => call.method === "PATCH");
    expect(edits.length).toBe(1);
    expect(edits[0]?.url).toBe(`${api}/admin/inventory/products/${productId}`);
    expect(edits[0]?.body).toMatchObject({
      name: "Champú reparador",
      lowStockThreshold: 2,
      active: false,
      taxBasisPoints: 2100,
      version: 1,
    });
    expect(app.texts()).toContain("Inactivo");
  });

  test("takes stock out of a product with its version and generation", async () => {
    const calls: Call[] = [];
    const app = await openMore(calls);
    await app.press("id:open-inventory");
    await app.waitFor(`id:product-${productId}`);
    await app.press(`id:product-${productId}`);
    await app.waitFor("id:product-consume");
    expect(app.texts().some((text) => text.includes("Pedido inicial"))).toBe(true);
    await app.press("id:product-consume");
    await app.waitFor("id:movement-quantity");

    // Too many units: nothing is sent.
    await app.type("id:movement-quantity", "9");
    await app.type("id:movement-reason", "Uso en cabina");
    await app.press("id:movement-save");
    await app.waitFor("text:No hay tanto en stock.");
    expect(calls.filter((call) => call.method === "POST").length).toBe(0);

    await app.clear("id:movement-quantity");
    await app.type("id:movement-quantity", "2");
    await app.press("id:movement-save");
    await app.waitFor("id:product-notice");
    expect(app.texts()).toContain("Guardado. En stock ahora: 3.");

    const moves = calls.filter((call) => call.method === "POST");
    expect(moves.length).toBe(1);
    expect(moves[0]?.url).toBe(`${api}/admin/inventory/products/${productId}/movements`);
    expect(moves[0]?.body).toMatchObject({
      kind: "consume",
      quantity: 2,
      reason: "Uso en cabina",
      version: 7,
      generation: "gen1",
      actorUserId: "u1",
    });
    expect(String(moves[0]?.body.idempotencyKey)).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
    expect("warehouseId" in (moves[0]?.body ?? {})).toBe(false);
  });
});
