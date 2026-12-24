import { describe, expect, open, test } from "nsh/test";

const server = "https://salon.example.com";
const api = `${server}/api`;
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const keyId = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const newKeyId = "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f";

const salonSettings = {
  name: "Salón Prueba",
  timezone: "Europe/Madrid",
  slotGranularityMinutes: 15,
  minNoticeMinutes: 60,
  maxDaysAhead: 60,
  onlineBookingEnabled: true,
  reminderFirstLeadMinutes: 1440,
  reminderSecondLeadMinutes: 120,
  defaultServiceTaxBasisPoints: 2100,
  defaultProductTaxBasisPoints: 2100,
  revision: "2026-12-01T10:00:00.000Z",
  generation: "gen1",
  businessProfile: {
    description: null,
    category: null,
    address: "Calle Mayor 1, Madrid",
    phone: "910000000",
    email: null,
    website: null,
    shop: null,
    instagram: null,
    rules: null,
    mobileService: false,
    amenities: [],
    published: true,
  },
  openingSchedule: {
    weekly: [[], ...Array.from({ length: 6 }, () => [{ startTime: "10:00", endTime: "20:00" }])],
    exceptions: [],
  },
};

const policy = {
  enabled: true,
  depositKind: "percent",
  depositValue: 2000,
  holdMinutes: 15,
  cancellationWindowMinutes: 1440,
  lateCancellationBasisPoints: 5000,
  noShowBasisPoints: 10000,
  trustedExempt: true,
  version: 3,
};

const key = {
  id: keyId,
  name: "Centralita",
  prefix: "ctm_ab12",
  scopes: ["catalog:read", "bookings:write"],
  createdAt: "2026-11-01T10:00:00.000Z",
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
};

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

type Request = { url: string; body?: string | null };

function network(calls: Call[], overrides: Record<string, unknown> = {}) {
  const record = (method: string, request: Request) =>
    calls.push({ method, url: request.url, body: JSON.parse(request.body || "{}") });
  let keys: (Omit<typeof key, "revokedAt"> & { revokedAt: string | null })[] = [key];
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
    [`GET ${api}/services*`]: { body: { services: [] } },
    [`GET ${api}/admin/settings/desktop`]: { body: salonSettings },
    [`GET ${api}/admin/settings/booking-policy/reviewed`]: {
      body: { generation: "gen1", policy },
    },
    [`GET ${api}/admin/api-keys`]: () => ({ body: { keys } }),
    [`POST ${api}/admin/api-keys`]: (request: Request) => {
      record("POST", request);
      const created = {
        ...key,
        id: newKeyId,
        name: "Web",
        prefix: "ctm_cd34",
        scopes: ["catalog:read", "bookings:read", "bookings:write"],
      };
      keys = [...keys, created];
      return { status: 201, body: { ...created, secret: "ctm_cd34_secretvalue" } };
    },
    [`DELETE ${api}/admin/api-keys/*`]: (request: Request) => {
      record("DELETE", request);
      keys = keys.map((item) =>
        request.url.endsWith(item.id) ? { ...item, revokedAt: "2026-12-09T11:00:00.000Z" } : item,
      );
      return { body: null };
    },
    ...overrides,
  };
}

async function openSettings(calls: Call[], overrides: Record<string, unknown> = {}) {
  const app = await open("../../../App.tsx", {
    locale: "es-ES",
    platform: "macos" as const,
    width: 1100,
    height: 1600,
    clock: { time: new Date("2026-12-09T11:00:00Z") },
    storage: {
      "citame.account": JSON.stringify({
        server,
        deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
      }),
    },
    network: network(calls, overrides),
    modules: {
      "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
      "nsh-extra": { "Push.available": () => false },
    },
  });
  await app.waitFor("id:agenda");
  await app.press("role:tab[Más]");
  await app.waitFor("id:open-settings-profile");
  return app;
}

const sent = (calls: Call[], method: string, path: string) =>
  calls.filter((call) => call.method === method && call.url.endsWith(path));

describe("settings", () => {
  test("saves the salon's name and phone against the revision shown", async () => {
    const calls: Call[] = [];
    const app = await openSettings(calls, {
      [`PUT ${api}/admin/settings/desktop`]: (request: Request) => {
        calls.push({ method: "PUT", url: request.url, body: JSON.parse(request.body || "{}") });
        const { generation: _, ...rest } = salonSettings;
        return {
          body: { ...rest, name: "Salón Nuevo", revision: "2026-12-09T11:00:01.000Z" },
        };
      },
      [`PUT ${api}/admin/settings/profile`]: (request: Request) => {
        calls.push({ method: "PUT", url: request.url, body: JSON.parse(request.body || "{}") });
        return {
          body: {
            ...salonSettings,
            name: "Salón Nuevo",
            revision: "2026-12-09T11:00:02.000Z",
            businessProfile: { ...salonSettings.businessProfile, phone: "911111111" },
          },
        };
      },
    });
    await app.press("id:open-settings-profile");
    await app.waitFor("id:profile-name");
    expect(app.value("id:profile-name")).toBe("Salón Prueba");
    expect(app.texts()).toContain("Europe/Madrid");

    await app.clear("id:profile-name");
    await app.type("id:profile-name", "Salón Nuevo");
    await app.clear("id:profile-phone");
    await app.type("id:profile-phone", "911111111");
    await app.waitFor("text:Tienes cambios sin guardar.");
    await app.press("id:profile-save");
    await app.waitFor("text:Guardado.");

    const named = sent(calls, "PUT", "/admin/settings/desktop");
    expect(named.length).toBe(1);
    expect(named[0]?.body).toEqual({
      expectedRevision: "2026-12-01T10:00:00.000Z",
      changes: { name: "Salón Nuevo" },
    });
    const profile = sent(calls, "PUT", "/admin/settings/profile");
    expect(profile.length).toBe(1);
    expect(profile[0]?.body).toEqual({
      generation: "gen1",
      expectedRevision: "2026-12-09T11:00:01.000Z",
      changes: { phone: "911111111" },
    });
    expect(app.shows("text:Tienes cambios sin guardar.")).toBe(false);
  });

  test("rejects invalid opening hours before sending", async () => {
    const calls: Call[] = [];
    const app = await openSettings(calls);
    await app.press("id:open-settings-profile");
    await app.waitFor("id:profile-hours-1");
    await app.clear("id:profile-hours-1");
    await app.type("id:profile-hours-1", "20-10");
    await app.press("id:profile-save");
    await app.waitFor("text:Revisa los campos marcados.");
    expect(calls.filter((call) => call.method === "PUT").length).toBe(0);
  });

  test("a deposit policy saved meanwhile reloads and says so", async () => {
    const calls: Call[] = [];
    let attempts = 0;
    const app = await openSettings(calls, {
      [`PUT ${api}/admin/settings/booking-policy/reviewed`]: (request: Request) => {
        calls.push({ method: "PUT", url: request.url, body: JSON.parse(request.body || "{}") });
        attempts += 1;
        if (attempts === 1)
          return {
            status: 409,
            body: { error: { code: "version_conflict", message: "Changed" } },
          };
        return {
          body: { generation: "gen1", policy: { ...policy, depositValue: 2550, version: 4 } },
        };
      },
    });
    await app.press("id:open-settings-booking");
    await app.waitFor("id:policy-value");
    expect(app.value("id:policy-value")).toBe("20");

    await app.clear("id:policy-value");
    await app.type("id:policy-value", "25,5");
    await app.press("id:policy-save");
    await app.waitFor("text:Alguien lo ha cambiado mientras tanto. Ahora se muestra lo último.");

    const first = sent(calls, "PUT", "/admin/settings/booking-policy/reviewed");
    expect(first.length).toBe(1);
    expect(first[0]?.body).toEqual({
      generation: "gen1",
      policy: { ...policy, depositValue: 2550 },
    });
    // The edit was dropped and the policy reloaded.
    await app.waitUntil(() => app.value("id:policy-value") === "20");

    await app.clear("id:policy-value");
    await app.type("id:policy-value", "25,5");
    await app.press("id:policy-save");
    await app.waitFor("text:Guardado.");
    expect(sent(calls, "PUT", "/admin/settings/booking-policy/reviewed").length).toBe(2);
    expect(app.value("id:policy-value")).toBe("25,5");
  });

  test("makes clients trusted automatically after some completed visits", async () => {
    const calls: Call[] = [];
    const app = await openSettings(calls, {
      [`PUT ${api}/admin/settings/booking-policy/reviewed`]: (request: Request) => {
        const body = JSON.parse(request.body || "{}");
        calls.push({ method: "PUT", url: request.url, body });
        return { body: { generation: "gen1", policy: { ...body.policy, version: 4 } } };
      },
    });
    await app.press("id:open-settings-booking");
    await app.waitFor("id:policy-trusted-after");
    await app.type("id:policy-trusted-after", "3");
    await app.press("id:policy-save");
    await app.waitFor("text:Guardado.");
    const saved = sent(calls, "PUT", "/admin/settings/booking-policy/reviewed");
    expect(saved[0]?.body).toEqual({
      generation: "gen1",
      policy: { ...policy, trustedAfterCompleted: 3 },
    });
  });

  test("creates an API key, shows its secret once and revokes a key", async () => {
    const calls: Call[] = [];
    const app = await openSettings(calls);
    await app.press("id:open-settings-api-keys");
    await app.waitFor(`id:api-key-${keyId}`);
    expect(app.texts()).toContain("Centralita");

    // Nothing is sent without a name.
    await app.press("id:api-key-create");
    await app.waitFor("text:Ponle un nombre a la clave.");
    expect(sent(calls, "POST", "/admin/api-keys").length).toBe(0);

    await app.type("id:api-key-name", "Web");
    await app.press("id:api-key-scope-bookings:read");
    await app.press("id:api-key-create");
    await app.waitFor("id:api-key-secret");
    expect(app.value("id:api-key-secret")).toBe("ctm_cd34_secretvalue");
    const created = sent(calls, "POST", "/admin/api-keys");
    expect(created.length).toBe(1);
    expect(created[0]?.body).toEqual({
      name: "Web",
      scopes: ["catalog:read", "bookings:read", "bookings:write"],
    });

    await app.press("id:api-key-done");
    await app.waitFor("id:api-key-name");
    expect(app.shows("id:api-key-secret")).toBe(false);
    await app.waitFor(`id:api-key-${newKeyId}`);

    const asked: string[] = [];
    app.onDialog((dialog) => {
      asked.push(dialog.title ?? "");
      return "Revocar";
    });
    await app.press(`id:api-key-revoke-${keyId}`);
    await app.waitFor("text:«Centralita» revocada.");
    expect(asked).toEqual(["¿Revocar «Centralita»?"]);
    const revoked = sent(calls, "DELETE", `/admin/api-keys/${keyId}`);
    expect(revoked.length).toBe(1);
    await app.waitFor("text:Revocada");
    expect(app.shows(`id:api-key-revoke-${keyId}`)).toBe(false);
  });

  test("offers only supported email providers when the server disables SMTP", async () => {
    const app = await openSettings([], {
      [`GET ${api}/admin/email-delivery?capabilities=1`]: {
        body: {
          revision: null,
          settings: { provider: "inherit" },
          serverEmailEnabled: true,
          hasSecret: false,
          smtpAvailable: false,
        },
      },
    });
    await app.press("id:open-settings-notifications");
    await app.press("id:open-settings-email");
    await app.waitFor("id:email-provider-inherit");
    expect(app.shows("id:email-provider-gmail")).toBe(false);
    expect(app.shows("id:email-provider-smtp")).toBe(false);
    expect(app.shows("id:email-provider-disabled")).toBe(true);
    await app.press("id:email-provider-resend");
  });

  test("shows the other settings pages and adds a home-visit zone", async () => {
    const calls: Call[] = [];
    const zoneId = "4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a";
    const calendarId = "5e6f7a8b-9c0d-4e1f-8a2b-4c5d6e7f8a9b";
    const centreId = "6f7a8b9c-0d1e-4f2a-9b3c-5d6e7f8a9b0c";
    let zones: unknown[] = [];
    const app = await openSettings(calls, {
      [`GET ${api}/admin/email-delivery?capabilities=1`]: {
        body: {
          revision: null,
          settings: { provider: "inherit" },
          serverEmailEnabled: true,
          hasSecret: false,
        },
      },
      [`GET ${api}/admin/whatsapp`]: {
        body: { setup: { appId: "1", configId: "2", version: "v21.0" }, connection: null },
      },
      [`GET ${api}/admin/whatsapp/deliveries`]: { body: [] },
      [`GET ${api}/admin/fiscal/settings`]: {
        body: {
          enabled: false,
          legalName: "",
          taxId: "",
          address: "",
          simplifiedSeries: "S",
          fullSeries: "F",
          rectifyingSeries: "R",
          environment: "test",
          enabledAt: null,
          submission: "off",
          invoicesIssued: 0,
          certificate: { expires: "2028-01-01T00:00:00Z", fingerprint: "AB:CD" },
          certificateExternal: false,
          canManage: true,
        },
      },
      [`GET ${api}/admin/home-visits/zones`]: () => ({ body: { zones, canManage: true } }),
      [`POST ${api}/admin/home-visits/zones`]: (request: Request) => {
        calls.push({ method: "POST", url: request.url, body: JSON.parse(request.body || "{}") });
        zones = [
          {
            id: zoneId,
            name: "Centro",
            postcodes: ["28013", "28012"],
            feeCents: 1250,
            travelMinutes: 20,
            active: true,
            sortOrder: 0,
          },
        ];
        return { status: 201, body: { zones, canManage: true } };
      },
      [`GET ${api}/admin/staff`]: {
        body: {
          staff: [{ id: staffId, displayName: "Eva", active: true, userId: "u1", serviceIds: [] }],
        },
      },
      [`GET ${api}/admin/staff-calendars/${staffId}`]: {
        body: {
          calendars: [
            {
              id: calendarId,
              staffId,
              label: "Personal",
              host: "calendar.google.com",
              lastSyncedAt: null,
              lastAttemptAt: "2026-12-09T10:00:00.000Z",
              lastError: "not_public",
              busyCount: 0,
              conflicts: 0,
              chainCentreId: null,
            },
          ],
          canManage: true,
        },
      },
      [`GET ${api}/admin/chain/centres`]: {
        body: {
          centres: [
            {
              id: centreId,
              name: "Nileo Norte",
              url: "https://norte.example.com",
              keyPrefix: "ctm_ee55",
              scopes: ["chain:read"],
              address: null,
              showInBooking: true,
              createdAt: "2026-11-01T10:00:00.000Z",
              lastSeenAt: null,
              lastError: null,
            },
          ],
        },
      },
    });

    await app.press("id:open-settings-notifications");
    await app.waitFor("id:reminder-first");
    expect(app.value("id:reminder-first")).toBe("1440");
    await app.press("id:open-settings-email");
    await app.waitFor("id:email-provider-inherit");
    expect(app.shows("id:email-provider-gmail")).toBe(true);
    expect(app.shows("id:email-provider-smtp")).toBe(true);
    await app.back();
    await app.press("id:open-settings-whatsapp");
    await app.waitFor("text:Sin conectar");
    await app.back();
    await app.back();

    await app.press("id:open-settings-fiscal");
    await app.waitFor("id:fiscal-legal-name");
    await app.waitFor("id:certificate-upload");
    expect(app.texts()).toContain("Sustituir certificado");
    expect(app.texts()).toContain("Facturación desactivada");
    await app.back();

    await app.press("id:open-settings-home-visits");
    await app.waitFor("id:home-visit-add");
    await app.press("id:home-visit-add");
    await app.waitFor("id:zone-name");
    await app.type("id:zone-name", "Centro");
    await app.type("id:zone-postcodes", "28013, 28012");
    await app.type("id:zone-fee", "12,5");
    await app.clear("id:zone-travel");
    await app.type("id:zone-travel", "20");
    await app.press("id:zone-save");
    await app.waitFor(`id:home-visit-zone-${zoneId}`);
    const created = sent(calls, "POST", "/admin/home-visits/zones");
    expect(created.length).toBe(1);
    expect(created[0]?.body).toEqual({
      name: "Centro",
      postcodes: ["28013", "28012"],
      feeCents: 1250,
      travelMinutes: 20,
      active: true,
    });
    await app.back();

    await app.press("id:open-settings-calendars");
    await app.waitFor(`id:calendars-staff-${staffId}`);
    await app.press(`id:calendars-staff-${staffId}`);
    await app.waitFor(`id:calendar-${calendarId}`);
    expect(app.texts()).toContain("La última actualización falló: la dirección no es pública.");
    await app.back();
    await app.back();

    await app.press("id:open-settings-chain");
    await app.waitFor(`id:chain-centre-${centreId}`);
    await app.press(`id:chain-centre-${centreId}`);
    expect(app.openedUrls()).toEqual(["https://norte.example.com"]);
  });

  test("connects a terminal, shows its secret once and tests it", async () => {
    const calls: Call[] = [];
    const methodId = "4c5d6e7f-8a9b-4c0d-8e1f-2a3b4c5d6e7f";
    const path = `${api}/admin/commerce/counter-methods/${methodId}/terminal`;
    let url: string | null = null;
    const app = await openSettings(calls, {
      [`GET ${api}/admin/commerce/counter-methods`]: () => ({
        body: {
          methods: [
            {
              id: methodId,
              builtin: "external_card",
              name: null,
              kind: "card",
              enabled: true,
              position: 1,
              terminal: url !== null,
            },
          ],
        },
      }),
      [`GET ${api}/admin/commerce/payment-hooks`]: { body: { hooks: [] } },
      [`GET ${path}`]: () => ({ body: { url } }),
      [`PUT ${path}`]: (request: Request) => {
        calls.push({ method: "PUT", url: request.url, body: JSON.parse(request.body || "{}") });
        url = "https://tpv.example.com/cobrar";
        return { body: { url, secret: "whsec_prueba" } };
      },
      [`POST ${path}/test`]: { body: { ok: false, status: 500, error: "http" } },
    });
    await app.press("id:open-settings-counter");
    await app.waitFor(`id:terminal-${methodId}-open`);
    await app.press(`id:terminal-${methodId}-open`);
    await app.waitFor(`id:terminal-${methodId}-url`);
    await app.type(`id:terminal-${methodId}-url`, "https://tpv.example.com/cobrar");
    await app.press(`id:terminal-${methodId}-save`);
    await app.waitFor("text:whsec_prueba");
    expect(sent(calls, "PUT", "/terminal")[0]?.body).toEqual({
      url: "https://tpv.example.com/cobrar",
    });
    await app.press("id:hook-secret-saved");
    expect(app.count("text:whsec_prueba")).toBe(0);
    await app.press(`id:terminal-${methodId}-test`);
    await app.waitFor("text:Ha respondido con un error (500)");
  });

  test("adds a payment notification with the events chosen", async () => {
    const calls: Call[] = [];
    const created = {
      id: "5d6e7f8a-9b0c-4d1e-8f2a-3b4c5d6e7f8a",
      name: "Contabilidad",
      url: "https://example.com/avisos",
      events: ["payment.succeeded"],
      enabled: true,
      deliveries: [],
    };
    let hooks: unknown[] = [];
    const app = await openSettings(calls, {
      [`GET ${api}/admin/commerce/counter-methods`]: { body: { methods: [] } },
      [`GET ${api}/admin/commerce/payment-hooks`]: () => ({ body: { hooks } }),
      [`POST ${api}/admin/commerce/payment-hooks`]: (request: Request) => {
        calls.push({ method: "POST", url: request.url, body: JSON.parse(request.body || "{}") });
        hooks = [created];
        return { status: 201, body: { ...created, secret: "whsec_aviso" } };
      },
    });
    await app.press("id:open-settings-counter");
    await app.waitFor("id:hook-new-name");
    await app.type("id:hook-new-name", "Contabilidad");
    await app.type("id:hook-new-url", "https://example.com/avisos");
    await app.press("id:hook-new-payment.refunded");
    await app.press("id:hook-new-add");
    await app.waitFor("text:whsec_aviso");
    expect(sent(calls, "POST", "/payment-hooks")[0]?.body).toEqual({
      name: "Contabilidad",
      url: "https://example.com/avisos",
      events: ["payment.succeeded"],
    });
    await app.waitFor(`id:hook-${created.id}-enabled`);
  });
});
