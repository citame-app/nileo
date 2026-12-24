import { describe, expect, open, test } from "nsh/test";

const server = "https://salon.example.com";
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const clientId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const otherClientId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const thread = {
  clientId,
  clientName: "Lucía Martín",
  lastAuthor: "client",
  preview: "¿Puedo cambiar la cita del viernes?",
  lastAt: "2026-12-09T07:45:00.000Z",
  unread: 2,
};
const answered = {
  clientId: otherClientId,
  clientName: "Marta Gil",
  lastAuthor: "staff",
  preview: "¡Gracias a ti!",
  lastAt: "2026-12-07T16:00:00.000Z",
  unread: 0,
};

const earlier = {
  id: "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a",
  author: "staff",
  staffName: "Ana",
  body: "Te esperamos el viernes a las 10:00.",
  createdAt: "2026-12-08T17:00:00.000Z",
};
const question = {
  id: "6e5d4c3b-2a1f-4e0d-9c8b-7a6f5e4d3c2b",
  author: "client",
  staffName: null,
  body: "¿Puedo cambiar la cita del viernes?",
  createdAt: "2026-12-09T07:45:00.000Z",
};
const answer = {
  id: "7f6e5d4c-3b2a-4f1e-8d9c-8b7a6f5e4d3c",
  author: "staff",
  staffName: "Ana Pérez",
  body: "Claro, ¿te va bien el sábado?",
  createdAt: "2026-12-09T08:00:00.000Z",
};

const oldest = {
  id: "4c3b2a1f-0e9d-4c8b-9a7f-6e5d4c3b2a1f",
  author: "client",
  staffName: null,
  body: "Hola, ¿tenéis hueco el viernes?",
  createdAt: "2026-12-01T10:00:00.000Z",
};

type Request = { url: string; method: string; body?: string | null };

function network(posts: Request[], role = "staff", paged = false) {
  let replied = false;
  const page = () => ({
    messages: replied ? [earlier, question, answer] : [earlier, question],
    hasEarlier: paged,
    unread: 0,
    clientName: "Lucía Martín",
  });
  return {
    [`POST ${server}/api/auth/app/token`]: {
      body: { access_token: "ca1.test", expires_in: 900, token_type: "Bearer" },
    },
    [`GET ${server}/api/me`]: {
      body: {
        user: { id: "u1", email: "ana@example.com", name: "Ana Pérez", role },
        staffId,
        accessPreset: "professional",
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
    [`GET ${server}/api/admin/messages?*`]: (request: Request) => ({
      body: {
        threads: request.url.includes("unread=1") ? [thread] : [thread, answered],
        total: request.url.includes("unread=1") ? 1 : 2,
        page: 1,
        pageSize: 25,
        unreadThreads: 1,
      },
    }),
    [`GET ${server}/api/admin/messages/${clientId}`]: () => ({ body: page() }),
    [`GET ${server}/api/admin/messages/${clientId}?*`]: {
      body: { messages: [oldest], hasEarlier: false, unread: 0, clientName: "Lucía Martín" },
    },
    [`GET ${server}/api/admin/whatsapp/desk`]: {
      body: {
        configured: true,
        connection: {
          phone: "+34 600 111 222",
          revision: "a".repeat(64),
          coexistence: false,
          expiresAt: null,
          rules: [
            {
              kind: "reminder_24h",
              templateId: "1234567",
              variables: ["client"],
              templateName: "recordatorio_cita",
              language: "es",
            },
          ],
        },
        deliveries: [
          {
            id: "8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d",
            kind: "reminder_24h",
            scheduledFor: "2026-12-08T09:00:00.000Z",
            status: "sent",
            delivery: "read",
            uncertain: false,
          },
          {
            id: "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e",
            kind: "reminder_24h",
            scheduledFor: "2026-12-08T10:00:00.000Z",
            status: "sent",
            delivery: null,
            uncertain: true,
          },
        ],
      },
    },
    [`POST ${server}/api/admin/messages/${clientId}/read`]: (request: Request) => {
      posts.push(request);
      return { body: page() };
    },
    [`POST ${server}/api/admin/messages/${clientId}`]: (request: Request) => {
      posts.push(request);
      replied = true;
      return { status: 201, body: page() };
    },
  };
}

const options = (posts: Request[], role?: string, paged?: boolean) => ({
  locale: "es-ES",
  platform: "macos" as const,
  clock: { time: new Date("2026-12-09T08:00:00Z") },
  storage: {
    "citame.account": JSON.stringify({
      server,
      deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
    }),
  },
  network: network(posts, role, paged),
  modules: {
    "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
    "nsh-extra": { "Push.available": () => false },
  },
});

/**
 * Headless runs play iOS, whose system tab bar the test cannot press: as a desktop, the Shell shows
 * its sidebar, whose sections are buttons with the tab's role and title.
 */
async function openMessages(posts: Request[], role?: string, paged?: boolean) {
  const app = await open("../../../App.tsx", options(posts, role, paged));
  await app.waitFor("role:tab[Más]");
  await app.press("role:tab[Más]");
  await app.waitFor("id:open-messages");
  await app.press("id:open-messages");
  await app.waitFor("text:Lucía Martín");
  return app;
}

describe("messages", () => {
  test("lists the conversations with what is unread", async () => {
    const app = await openMessages([]);
    const texts = app.texts();
    expect(texts).toContain("Marta Gil");
    expect(texts).toContain("¿Puedo cambiar la cita del viernes?");
    expect(texts).toContain("08:45");
    expect(texts).toContain("2");
    expect(texts).toContain("Sin leer (1)");

    await app.press("text:Sin leer (1)");
    await app.waitUntil(() => !app.texts().includes("Marta Gil"));
    expect(
      app.requests().some((r) => r.url.includes("/admin/messages?") && r.url.includes("unread=1")),
    ).toBe(true);
  });

  test("opens a conversation, marks it read and sends a reply", async () => {
    const posts: Request[] = [];
    const app = await openMessages(posts);
    await app.press(`id:thread-${clientId}`);
    await app.waitFor("text:Te esperamos el viernes a las 10:00.");
    expect(app.texts()).toContain("Hoy");
    expect(app.texts()).toContain("Ayer");
    expect(posts.map((p) => p.url)).toEqual([`${server}/api/admin/messages/${clientId}/read`]);
    // The client's name comes with the thread: no second request for the client.
    // (The clients tab may load its segments; that is not a lookup of this client.)
    expect(app.requests().some((r) => r.url.includes(`/admin/clients/${clientId}`))).toBe(false);
    expect(app.shows("id:load-earlier")).toBe(false);

    expect(app.enabled("id:send")).toBe(false);
    await app.type("id:reply", "  Claro, ¿te va bien el sábado?  ");
    await app.press("id:send");
    await app.waitFor("text:Claro, ¿te va bien el sábado?");
    const sent = posts.find((p) => p.url === `${server}/api/admin/messages/${clientId}`);
    const body = JSON.parse(sent?.body ?? "{}");
    expect(body.body).toBe("Claro, ¿te va bien el sábado?");
    expect(body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(Object.keys(body).sort()).toEqual(["body", "idempotencyKey"]);
    expect(app.value("id:reply")).toBe("");
  });

  test("looks for new messages every 20 seconds while open", async () => {
    const app = await openMessages([]);
    await app.press(`id:thread-${clientId}`);
    await app.waitFor("text:Te esperamos el viernes a las 10:00.");
    const polls = () =>
      app
        .requests()
        .filter((r) => r.method === "GET" && r.url === `${server}/api/admin/messages/${clientId}`)
        .length;
    expect(polls()).toBe(0);
    const clock = app.clock;
    if (!clock) throw new Error("The test runs on a manual clock");
    await clock.runFor(20_000);
    await app.waitUntil(() => polls() === 1);
    await app.setLifecycle("background");
    await clock.runFor(60_000);
    expect(polls()).toBe(1);
  });

  test("pages back to older messages", async () => {
    const app = await openMessages([], "staff", true);
    await app.press(`id:thread-${clientId}`);
    await app.waitFor("text:Te esperamos el viernes a las 10:00.");
    await app.waitFor("text:Hola, ¿tenéis hueco el viernes?");
    const older = app.requests().filter((r) => r.url.includes("?before="));
    expect(older[0]?.url).toBe(`${server}/api/admin/messages/${clientId}?before=${earlier.id}`);
    // That page was the first one: nothing more to load.
    await app.waitUntil(() => !app.shows("id:load-earlier"));
    expect(app.requests().filter((r) => r.url.includes("?before=")).length).toBe(1);
  });

  test("the owner reads the WhatsApp desk; staff do not see it", async () => {
    const staff = await openMessages([]);
    expect(staff.shows("id:open-whatsapp-desk")).toBe(false);

    const app = await openMessages([], "owner");
    await app.waitFor("id:open-whatsapp-desk");
    await app.press("id:open-whatsapp-desk");
    await app.waitFor("id:whatsapp-desk-phone");
    const texts = app.texts();
    expect(texts).toContain("+34 600 111 222");
    expect(texts).toContain("recordatorio_cita · es");
    expect(texts).toContain("Leído");
    expect(texts).toContain("Sin confirmar");
    await app.press("id:whatsapp-desk-close");
    await app.waitUntil(() => !app.shows("id:whatsapp-desk"));
  });
});
