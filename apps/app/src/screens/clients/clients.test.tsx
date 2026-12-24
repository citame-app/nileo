import { describe, expect, open, test } from "nsh/test";

const server = "https://salon.example.com";
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const lucia = {
  id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  name: "Lucía Martín",
  phone: "612345678",
  email: "lucia@example.com",
  emailEditable: true,
  notes: "Alergia al látex",
  tags: ["vip"],
  contactDetails: { firstName: "Lucía", lastName: "Martín" },
  detailsVersion: 2,
  createdAt: "2025-03-01T10:00:00.000Z",
  updatedAt: "2026-11-30T10:00:00.000Z",
  appointmentCount: 2,
  lastVisitAt: "2026-11-20T09:30:00.000Z",
};
const marta = {
  ...lucia,
  id: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
  name: "Marta Gil",
  phone: null,
  email: "marta@example.com",
  notes: null,
  tags: [],
  appointmentCount: 0,
  lastVisitAt: null,
};
const service = {
  serviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
  name: "Manicura semipermanente",
  durationMinutes: 60,
  bufferMinutes: 0,
  priceCents: 2500,
  currency: "EUR",
};
const appointment = (id: string, startsAt: string, endsAt: string, status: string) => ({
  id,
  staffId,
  clientId: lucia.id,
  startsAt,
  endsAt,
  status,
  notes: null,
  version: 1,
  services: [service],
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-01T10:00:00.000Z",
});
const upcoming = appointment(
  "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a",
  "2026-12-15T10:00:00.000Z",
  "2026-12-15T11:00:00.000Z",
  "booked",
);
const past = appointment(
  "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b",
  "2026-11-20T09:30:00.000Z",
  "2026-11-20T10:30:00.000Z",
  "completed",
);

const photoId = "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c";
const session = {
  id: "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
  appointmentId: null,
  performedOn: "2026-11-20",
  region: "underarm_left",
  fitzpatrick: 3,
  hairColor: "dark_brown",
  filterNm: 640,
  fluence: 14.5,
  pulseMs: null,
  shots: 120,
  reaction: "erythema",
  nextWeeks: null,
  notes: "",
  createdAt: "2026-11-20T10:00:00.000Z",
  updatedAt: "2026-11-20T10:00:00.000Z",
};
const care = {
  clientId: lucia.id,
  profile: {
    bodyType: "female",
    fitzpatrick: 3,
    hairColor: "dark_brown",
    alerts: "Toma isotretinoína",
    updatedAt: "2026-11-01T10:00:00.000Z",
  },
  marks: [
    {
      id: "8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e",
      region: "forearm_left",
      x: 0.3,
      y: 1.1,
      z: 0.1,
      kind: "tattoo",
      label: "Tatuaje rosa",
      note: "",
      avoidIpl: true,
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
    },
  ],
  sessions: [session],
  canEdit: true,
};
const photo = {
  id: photoId,
  clientId: lucia.id,
  caption: "Antes de la primera sesión",
  capturedOn: "2026-11-20",
  width: 800,
  height: 800,
  bytes: 50000,
  version: 1,
  createdAt: "2026-11-20T10:00:00.000Z",
  updatedAt: "2026-11-20T10:00:00.000Z",
};

interface Recorded {
  patches: string[];
  posts: string[];
  controls?: string[];
  puts?: string[];
  photos?: string[];
  deletes?: string[];
}

function network(recorded: Recorded, preset = "professional", patchStatus = 200) {
  let current = { ...lucia };
  let controls = {
    clientId: lucia.id,
    tags: ["vip"],
    bookingAccess: "normal",
    reason: null as string | null,
    version: 3,
    canManageBookingAccess: preset === "manager",
  };
  let photos = [photo];
  return {
    [`POST ${server}/api/auth/app/token`]: {
      body: { access_token: "ca1.test", expires_in: 900, token_type: "Bearer" },
    },
    [`GET ${server}/api/me`]: {
      body: {
        user: { id: "u1", email: "ana@example.com", name: "Ana Pérez", role: "staff" },
        staffId,
        accessPreset: preset,
        clientId: null,
        phone: null,
      },
    },
    [`GET ${server}/api/salon`]: {
      body: {
        name: "Salón Prueba",
        timezone: "Europe/Madrid",
        slotGranularityMinutes: 15,
        minNoticeMinutes: 0,
        maxDaysAhead: 60,
      },
    },
    [`GET ${server}/api/appointments/calendar*`]: {
      body: {
        timezone: "Europe/Madrid",
        from: "2026-12-08T23:00:00.000Z",
        to: "2026-12-09T23:00:00.000Z",
        staff: [{ id: staffId, displayName: "Ana" }],
        appointments: [],
        timeOff: [],
        workingWindows: [],
      },
    },
    [`GET ${server}/api/admin/notifications/inbox*`]: {
      body: { page: 1, pageSize: 20, total: 0, entries: [] },
    },
    [`GET ${server}/api/admin/clients?*`]: (request: { url: string }) => {
      const search = new URL(request.url).searchParams.get("search");
      const clients = search ? [current].filter((c) => c.name.includes(search)) : [current, marta];
      return { body: { page: 1, pageSize: 30, total: clients.length, clients } };
    },
    [`GET ${server}/api/admin/clients/segments`]: {
      body: {
        lapsedDays: 60,
        segments: [
          { segment: "loyal", count: 1 },
          { segment: "lapsed", count: 0 },
        ],
      },
    },
    [`GET ${server}/api/admin/clients/${lucia.id}`]: () => ({
      body: { client: current, appointments: [upcoming, past] },
    }),
    [`PATCH ${server}/api/admin/clients/${lucia.id}`]: (request: { body?: string | null }) => {
      recorded.patches.push(request.body ?? "");
      if (patchStatus !== 200)
        return {
          status: patchStatus,
          body: { error: { code: "version_conflict", message: "The contact changed" } },
        };
      const changes = JSON.parse(request.body ?? "{}");
      current = {
        ...current,
        ...(changes.phone !== undefined ? { phone: changes.phone } : {}),
        updatedAt: "2026-12-09T08:00:00.000Z",
      };
      return { body: current };
    },
    [`POST ${server}/api/admin/clients`]: (request: { body?: string | null }) => {
      recorded.posts.push(request.body ?? "");
      const input = JSON.parse(request.body ?? "{}");
      current = { ...marta, ...input, emailEditable: true, appointmentCount: 0 };
      return { status: 201, body: current };
    },
    [`GET ${server}/api/admin/clients/${lucia.id}/controls`]: () => ({ body: controls }),
    [`PATCH ${server}/api/admin/clients/${lucia.id}/controls`]: (request: {
      body?: string | null;
    }) => {
      recorded.controls?.push(request.body ?? "");
      const input = JSON.parse(request.body ?? "{}");
      controls = {
        ...controls,
        ...(input.tags ? { tags: input.tags } : {}),
        ...(input.bookingAccess
          ? { bookingAccess: input.bookingAccess, reason: input.reason }
          : {}),
        version: controls.version + 1,
      };
      return { body: controls };
    },
    [`GET ${server}/api/admin/clients/${lucia.id}/care`]: { body: care },
    [`PUT ${server}/api/admin/clients/${lucia.id}/care/ipl/*`]: (request: {
      body?: string | null;
    }) => {
      recorded.puts?.push(request.body ?? "");
      const input = JSON.parse(request.body ?? "{}");
      return {
        body: {
          ...care,
          sessions: [
            ...care.sessions,
            {
              ...session,
              ...input,
              id: "9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f",
              createdAt: "2026-12-09T08:00:00.000Z",
              updatedAt: "2026-12-09T08:00:00.000Z",
            },
          ],
        },
      };
    },
    [`GET ${server}/api/admin/clients/${lucia.id}/photos`]: () => ({
      body: { photos, canEdit: true, limit: 20 },
    }),
    [`GET ${server}/api/admin/clients/${lucia.id}/photos/*/image`]: {
      headers: { "content-type": "image/jpeg" },
      body: "jpeg",
    },
    [`POST ${server}/api/admin/clients/${lucia.id}/photos`]: (request: {
      body?: string | null;
    }) => {
      recorded.photos?.push(request.body ?? "");
      const input = JSON.parse(request.body ?? "{}");
      const added = {
        ...photo,
        id: "0d1e2f3a-4b5c-4d6e-9f7a-8b9c0d1e2f3a",
        caption: input.caption,
      };
      photos = [...photos, added];
      return { status: 201, body: added };
    },
    [`DELETE ${server}/api/admin/clients/${lucia.id}`]: (request: { url: string }) => {
      recorded.deletes?.push(request.url);
      return { body: { id: lucia.id, deleted: true } };
    },
    [`GET ${server}/api/appointments/${past.id}/calendar-entry*`]: {
      body: { ...past, clientName: lucia.name, serviceNames: [service.name] },
    },
    [`GET ${server}/api/admin/clients/*`]: () => ({
      body: { client: current, appointments: [] },
    }),
  };
}

const options = (recorded: Recorded, preset?: string, patchStatus?: number) => ({
  locale: "es-ES",
  platform: "macos" as const,
  width: 1100,
  height: 800,
  clock: { time: new Date("2026-12-09T08:00:00Z") },
  storage: {
    "citame.account": JSON.stringify({ server, deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f" }),
  },
  network: network(recorded, preset, patchStatus),
  modules: {
    "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
    "nsh-extra": { "Push.available": () => false },
  },
});

type App = Awaited<ReturnType<typeof open>>;

/**
 * Signed in on the agenda, the user picks the Clients section. Headless, the phones' system tab bar
 * (`TabBar` of nsh/mobile, `id:tabs`) is native and has no views a step can press, so these tests run
 * as a desktop (`platform: "macos"`), whose sidebar the Shell draws with `role="tab"` buttons: the
 * same sections and stacks, chosen the way a user does.
 */
async function openClients(recorded: Recorded, preset?: string, patchStatus?: number) {
  const app = await open("../../../App.tsx", options(recorded, preset, patchStatus));
  await app.waitFor("id:agenda");
  await app.press("role:tab[Clientes]");
  await app.waitFor("id:clients");
  return app;
}

async function settle(app: App) {
  // The search waits for typing to pause.
  await app.clock?.runFor(400);
}

describe("clients", () => {
  test("searches the directory and opens a client", async () => {
    const recorded: Recorded = { patches: [], posts: [] };
    const app = await openClients(recorded);
    await app.waitFor("text:Marta Gil");
    expect(app.texts()).toContain("612345678 · Última visita 20 nov 2026");
    expect(app.texts()).toContain("marta@example.com · Aún sin visitas");

    await app.type("id:client-search", "Lucía");
    await settle(app);
    await app.waitUntil(() => !app.shows("Marta Gil"));
    const searched = app
      .requests()
      .map((r) => r.url)
      .filter((url) => url.includes("/admin/clients?"));
    // One request for the whole word, not one per key.
    expect(searched.filter((url) => url.includes("search=")).length).toBe(1);
    expect(searched.at(-1)).toContain("search=Luc%C3%ADa");

    await app.press(`id:client-${lucia.id}`);
    await app.waitFor("id:client-notes");
    expect(app.texts()).toContain("Alergia al látex");
    expect(app.texts()).toContain("vip");
    // Upcoming first (booked), then the history (done), in the salon's time.
    expect(app.texts()).toContain("Mar, 15 dic, 11:00");
    expect(app.texts()).toContain("Vie, 20 nov, 10:30");
    expect(app.texts()).toContain("Reservada");
    expect(app.texts()).toContain("Realizada");
    await app.press(`id:client-appointment-${past.id}`);
    await app.waitFor("id:appointment");
    await app.waitFor("text:Manicura semipermanente");
  });

  test("filters the directory by an automatic group with its count", async () => {
    const recorded: Recorded = { patches: [], posts: [] };
    const app = await openClients(recorded);
    await app.waitFor("text:Marta Gil");
    await app.waitFor("text:Clientela fiel · 1");
    expect(app.texts()).toContain("Sin visitas en 60 días · 0");

    await app.press("id:client-segment-loyal");
    await settle(app);
    const listed = app
      .requests()
      .map((r) => r.url)
      .filter((url) => url.includes("/admin/clients?"));
    expect(listed.at(-1)).toContain("segment=loyal");

    await app.press("id:client-segment-all");
    await settle(app);
    expect(
      app
        .requests()
        .map((r) => r.url)
        .filter((url) => url.includes("/admin/clients?"))
        .at(-1),
    ).not.toContain("segment=");
  });

  test("calls and writes from the client's page", async () => {
    const recorded: Recorded = { patches: [], posts: [] };
    const app = await openClients(recorded);
    await app.press(`id:client-${lucia.id}`);
    await app.waitFor("id:client-call");
    await app.press("id:client-call");
    await app.press("id:client-whatsapp");
    expect(app.openedUrls()).toEqual(["tel:612345678", "https://wa.me/34612345678"]);
  });

  test("edits the phone with the version it showed", async () => {
    const recorded: Recorded = { patches: [], posts: [] };
    const app = await openClients(recorded);
    await app.press(`id:client-${lucia.id}`);
    await app.waitFor("id:client-edit");
    await app.press("id:client-edit");
    await app.waitFor("id:client-form-phone");
    await app.clear("id:client-form-phone");
    await app.type("id:client-form-phone", "+34 699 111 222");
    await app.press("id:client-form-save");
    await app.waitFor("text:+34 699 111 222");
    expect(JSON.parse(recorded.patches[0] ?? "{}")).toEqual({
      phone: "+34 699 111 222",
      expectedUpdatedAt: lucia.updatedAt,
      emailChange: { email: "lucia@example.com", expectedUpdatedAt: lucia.updatedAt },
    });
  });

  test("adds a birthday and an address, with the details version shown", async () => {
    const recorded: Recorded = { patches: [], posts: [] };
    const app = await openClients(recorded);
    await app.press(`id:client-${lucia.id}`);
    await app.waitFor("id:client-edit");
    await app.press("id:client-edit");
    await app.waitFor("id:client-form-birthday");
    await app.type("id:client-form-birthday", "31/02");
    await app.press("id:client-form-save");
    await app.waitFor("text:Escribe el cumpleaños como dd/mm o dd/mm/aaaa.");
    expect(recorded.patches).toHaveLength(0);
    await app.clear("id:client-form-birthday");
    await app.type("id:client-form-birthday", "14/3/1990");
    await app.type("id:client-form-address", "Calle Mayor 1, Madrid");
    await app.press("id:client-form-save");
    await app.waitUntil(() => recorded.patches.length === 1);
    expect(JSON.parse(recorded.patches[0] ?? "{}")).toEqual({
      contactDetails: {
        firstName: "Lucía",
        lastName: "Martín",
        address: "Calle Mayor 1, Madrid",
        birthday: { day: 14, month: 3, year: 1990 },
      },
      detailsVersion: 2,
      expectedUpdatedAt: lucia.updatedAt,
      emailChange: { email: "lucia@example.com", expectedUpdatedAt: lucia.updatedAt },
    });
  });

  test("changes tags and blocks booking with a reason", async () => {
    const recorded: Recorded = { patches: [], posts: [], controls: [] };
    const app = await openClients(recorded, "manager");
    await app.press(`id:client-${lucia.id}`);
    await app.waitFor("id:client-controls");
    await app.press("id:client-controls");
    await app.waitFor("id:tag-input");
    await app.press("id:tag-remove-vip");
    await app.type("id:tag-input", " Novia ");
    await app.press("id:tag-add");
    await app.waitFor("text:novia");
    await app.press("text:Bloqueado");
    await app.waitFor("id:access-reason");
    await app.press("id:controls-save");
    await app.waitFor("text:Indica el motivo del cambio de acceso.");
    expect(recorded.controls).toHaveLength(0);
    await app.type("id:access-reason", "No se presenta");
    await app.press("id:controls-save");
    await app.waitUntil(() => recorded.controls?.length === 1);
    expect(JSON.parse(recorded.controls?.[0] ?? "{}")).toEqual({
      version: 3,
      tags: ["novia"],
      bookingAccess: "blocked",
      reason: "No se presenta",
    });
    await app.waitUntil(() => !app.shows("id:tag-input"));
    expect(app.texts()).toContain("Bloqueado");
    expect(app.texts()).toContain("novia");
  });

  test("a professional edits tags but not booking access", async () => {
    const recorded: Recorded = { patches: [], posts: [], controls: [] };
    const app = await openClients(recorded);
    await app.press(`id:client-${lucia.id}`);
    await app.waitFor("id:client-controls");
    await app.press("id:client-controls");
    await app.waitFor("id:tag-input");
    expect(app.shows("text:De confianza")).toBe(false);
    expect(app.shows("id:client-delete")).toBe(false);
  });

  test("reads the care sheet and adds an IPL session", async () => {
    const recorded: Recorded = { patches: [], posts: [], puts: [] };
    const app = await openClients(recorded);
    await app.press(`id:client-${lucia.id}`);
    await app.waitFor("id:care-alerts");
    const texts = app.texts();
    expect(texts).toContain("Toma isotretinoína");
    expect(texts).toContain("III");
    expect(texts).toContain("Castaño oscuro");
    expect(texts).toContain("Tatuaje rosa");
    expect(texts).toContain("Evitar IPL");
    expect(texts).toContain("14,5 J/cm² · 640 nm · Eritema");

    await app.press("id:care-add-session");
    await app.waitFor("id:session-date");
    expect(app.value("id:session-date")).toBe("09/12/2026");
    await app.press("id:session-save");
    await app.waitFor("text:Elige la zona tratada.");
    await app.press("id:session-region-face");
    await app.type("id:session-fluence", "12,5");
    await app.type("id:session-filter", "590");
    await app.press("id:session-save");
    await app.waitUntil(() => recorded.puts?.length === 1);
    const body = JSON.parse(recorded.puts?.[0] ?? "{}");
    expect(body).toMatchObject({
      performedOn: "2026-12-09",
      region: "face",
      fluence: 12.5,
      filterNm: 590,
      shots: null,
      reaction: "none",
      expectedUpdatedAt: null,
    });
    const putUrl = app.requests().find((r) => r.method === "PUT")?.url ?? "";
    expect(putUrl).toMatch(/\/care\/ipl\/[0-9a-f-]{36}$/);
    await app.waitFor("text:12,5 J/cm² · 590 nm · Sin reacción");
  });

  test("shows the photos and adds one from the library", async () => {
    const recorded: Recorded = { patches: [], posts: [], photos: [] };
    const app = await openClients(recorded);
    await app.press(`id:client-${lucia.id}`);
    await app.waitFor(`id:photo-${photoId}`);
    // The image comes with the device's token, not from a public address.
    await app.waitUntil(() =>
      app.requests().some((r) => r.url.endsWith(`/photos/${photoId}/image`)),
    );
    const image = app.requests().find((r) => r.url.endsWith(`/photos/${photoId}/image`));
    expect(image?.headers?.authorization).toBe("Bearer ca1.test");
    await app.press(`id:photo-${photoId}`);
    await app.waitFor("id:photo-caption");
    expect(app.texts()).toContain("Antes de la primera sesión");

    app.onPick(() => [
      { name: "foto.jpg", type: "image/jpeg", data: new Uint8Array([1, 2, 3, 4]) },
    ]);
    await app.press("text:Cerrar");
    await app.waitUntil(() => !app.shows("id:photo-caption"));
    await app.press("id:photo-add");
    await app.waitFor("id:photo-caption-input");
    expect(app.picks()[0]).toMatchObject({ kind: "images", maxDimension: 1024 });
    await app.press("id:photo-upload");
    await app.waitFor("text:Escribe una descripción breve.");
    await app.type("id:photo-caption-input", "Después");
    await app.press("id:photo-upload");
    await app.waitFor("text:Confirma que hay permiso para la foto.");
    await app.press("id:photo-permission");
    await app.press("id:photo-upload");
    await app.waitUntil(() => recorded.photos?.length === 1);
    const body = JSON.parse(recorded.photos?.[0] ?? "{}");
    expect(body).toMatchObject({
      caption: "Después",
      permissionConfirmed: true,
      imageBase64: "AQIDBA==",
    });
    expect(body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    await app.waitUntil(() => !app.shows("id:photo-caption-input"));
  });

  test("a manager deletes a client after confirming", async () => {
    const recorded: Recorded = { patches: [], posts: [], deletes: [] };
    const app = await openClients(recorded, "manager");
    await app.press(`id:client-${lucia.id}`);
    await app.waitFor("id:client-delete");
    app.onDialog(() => "Mantener");
    await app.press("id:client-delete");
    expect(recorded.deletes).toHaveLength(0);
    expect(app.dialogs()[0]).toMatchObject({ title: "¿Eliminar a Lucía Martín?" });
    app.onDialog(() => "Eliminar");
    await app.press("id:client-delete");
    await app.waitUntil(() => recorded.deletes?.length === 1);
    await app.waitFor("id:clients");
  });

  test("says so when someone else changed the client meanwhile", async () => {
    const recorded: Recorded = { patches: [], posts: [] };
    const app = await openClients(recorded, "professional", 409);
    await app.press(`id:client-${lucia.id}`);
    await app.waitFor("id:client-edit");
    await app.press("id:client-edit");
    await app.waitFor("id:client-form-notes");
    await app.type("id:client-form-notes", ". Prefiere tardes");
    await app.press("id:client-form-save");
    await app.waitFor("text:Alguien lo ha cambiado mientras tanto. Ahora se muestra lo último.");
    expect(recorded.patches).toHaveLength(1);
  });

  test("adds a client from the directory", async () => {
    const recorded: Recorded = { patches: [], posts: [] };
    const app = await openClients(recorded);
    await app.waitFor("text:Marta Gil");
    await app.press("id:client-add");
    await app.waitFor("id:client-form-name");
    await app.press("id:client-form-save");
    await app.waitFor("text:Escribe el nombre.");
    await app.type("id:client-form-name", "Elena Ruiz");
    await app.type("id:client-form-phone", "600 000 111");
    await app.press("id:client-form-save");
    await app.waitFor("id:client");
    const body = JSON.parse(recorded.posts[0] ?? "{}");
    expect(body).toMatchObject({ name: "Elena Ruiz", phone: "600 000 111", email: null });
    expect(typeof body.id).toBe("string");
  });

  test("explains when the user has no access to clients", async () => {
    const recorded: Recorded = { patches: [], posts: [] };
    const app = await openClients(recorded, "restricted");
    await app.waitFor("text:No tienes acceso a la clientela");
    expect(app.shows("id:client-add")).toBe(false);
    expect(app.requests().some((r) => r.url.includes("/admin/clients"))).toBe(false);
  });
});
