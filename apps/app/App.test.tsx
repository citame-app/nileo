import { describe, expect, open, type StubRequest, type StubResponse, test } from "nsh/test";

describe("signed out", () => {
  test("uses the saved Prisma font", async () => {
    const app = await open("./App.tsx", {
      locale: "es-ES",
      storage: { "citame.preferences": JSON.stringify({ themeId: "prisma" }) },
    });
    await app.waitFor("text:Continuar");
    expect(app.spanStyle("text:Dirección de Nileo de tu salón").fontFamily).toBe("DM Sans");
    expect(app.spanStyle("id:sign-in-title >> text:Nileo").fontFamily).toBe("DM Sans");
  });

  test("draws Aurora with Sora headings, round buttons and its glow", async () => {
    const app = await open("./App.tsx", {
      locale: "es-ES",
      storage: { "citame.preferences": JSON.stringify({ themeId: "aurora" }) },
    });
    await app.waitFor("text:Continuar");
    expect(app.spanStyle("id:sign-in-title >> text:Nileo").fontFamily).toBe("Sora");
    expect(app.spanStyle("text:Dirección de Nileo de tu salón").fontFamily).toBe("Inter");
    const corners = app.viewStyle("id:sign-in")?.cornerRadii ?? [];
    expect(Math.min(...corners)).toBeGreaterThanOrEqual(999);
  });

  test("asks for the salon's address", async () => {
    const app = await open("./App.tsx", { locale: "es-ES" });
    await app.waitFor("text:Continuar");
    expect(app.texts()).toContain("Dirección de Nileo de tu salón");
    expect(app.spanStyle("id:sign-in-title >> text:Nileo").fontFamily).toBe("Lora");
    expect(app.spanStyle("text:Dirección de Nileo de tu salón").fontFamily).toBe("Nunito Sans");
  });

  test("explains an address that can't be a Nileo server", async () => {
    const app = await open("./App.tsx", { locale: "en-US" });
    await app.waitFor("id:server");
    await app.type("id:server", "http://salon.example.com");
    await app.press("id:sign-in");
    await app.waitFor("text:That doesn't look like a Nileo address. Check it and try again.");
  });

  test("remembers the last salon", async () => {
    const app = await open("./App.tsx", {
      locale: "en-US",
      storage: { "citame.lastServer": "https://salon.example.com" },
    });
    await app.waitUntil(() => app.value("id:server") === "salon.example.com");
  });
});

const server = "https://salon.example.com";
const staffId = "7a6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const appointment = {
  id: "0f1e2d3c-4b5a-4968-8776-655443322110",
  staffId,
  clientId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  startsAt: "2026-12-09T09:30:00.000Z",
  endsAt: "2026-12-09T10:30:00.000Z",
  status: "booked",
  notes: "Alergia al látex",
  version: 3,
  services: [
    {
      serviceId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
      name: "Manicura semipermanente",
      durationMinutes: 60,
      bufferMinutes: 0,
      priceCents: 2500,
      currency: "EUR",
    },
  ],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  clientName: "Lucía Martín",
  serviceNames: ["Manicura semipermanente"],
};

type Route = StubResponse | ((request: StubRequest) => StubResponse);

const tokenOk: StubResponse = {
  body: { access_token: "ca1.test", expires_in: 900, token_type: "Bearer" },
};

function network(updates: string[] = [], token: Route = tokenOk) {
  return {
    [`POST ${server}/api/auth/app/token`]: token,
    [`GET ${server}/api/me`]: {
      body: {
        user: { id: "u1", email: "ana@example.com", name: "Ana Pérez", role: "staff" },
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
        appointments: [appointment],
        timeOff: [],
        workingWindows: [],
      },
    },
    [`GET ${server}/api/appointments/${appointment.id}/calendar-entry*`]: () => ({
      body: updates.length ? { ...appointment, status: "completed", version: 4 } : appointment,
    }),
    [`PATCH ${server}/api/appointments/${appointment.id}`]: (request: { body?: string | null }) => {
      updates.push(request.body ?? "");
      return { body: { ...appointment, status: "completed", version: 4 } };
    },
    [`GET ${server}/api/admin/notifications/inbox*`]: {
      body: { page: 1, pageSize: 20, total: 0, entries: [] },
    },
  };
}

const options = (updates?: string[], token?: Route) => ({
  locale: "es-ES",
  clock: { time: new Date("2026-12-09T08:00:00Z") },
  storage: {
    "citame.account": JSON.stringify({
      server,
      deviceId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
    }),
  },
  network: network(updates, token),
  modules: {
    "citame-native": { "DeviceKey.sign": () => "s".repeat(86) },
    "nsh-extra": { "Push.available": () => false },
  },
});

describe("signed in", () => {
  test("shows the day's appointments in the salon's time", async () => {
    const app = await open("./App.tsx", options());
    await app.waitFor("text:Lucía Martín");
    expect(app.texts()).toContain("10:30");
    expect(app.texts()).toContain("1 cita");
  });

  test("marks an appointment as done with the version it showed", async () => {
    const updates: string[] = [];
    const app = await open("./App.tsx", options(updates));
    await app.waitFor("text:Lucía Martín");
    await app.press(`id:appointment-0f1e2d3c-4b5a-4968-8776-655443322110`);
    await app.waitFor("id:complete");
    expect(app.texts()).toContain("Alergia al látex");
    await app.press("id:complete");
    await app.waitFor("text:Realizada");
    expect(JSON.parse(updates[0] ?? "{}")).toEqual({ version: 3, status: "completed" });
  });
});

describe("desktop sign-in", () => {
  const redirect = "http://127.0.0.1:49152/callback";
  const deviceId = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";

  function desktop(calls: { listen: number; pages: unknown[]; bodies: string[] }) {
    return {
      locale: "es-ES",
      platform: "macos" as const,
      clock: { time: new Date("2026-12-09T08:00:00Z") },
      network: {
        ...network(),
        [`POST ${server}/api/auth/oauth2/token`]: (request: StubRequest) => {
          calls.bodies.push(request.body ?? "");
          return { body: { access_token: "enroll.jwt", token_type: "Bearer", expires_in: 900 } };
        },
        [`POST ${server}/api/auth/app/link`]: { body: { deviceId } },
      },
      modules: {
        "citame-native": {
          "Loopback.listen": () => {
            calls.listen += 1;
            return redirect;
          },
          // The browser comes back to the listener with the request's state.
          "Loopback.wait": (state: string, page: unknown) => {
            calls.pages.push(page);
            return `${redirect}?code=the-code&state=${encodeURIComponent(state)}`;
          },
          "Loopback.close": () => undefined,
          "DeviceKey.publicKey": () => "p".repeat(43),
          "DeviceKey.sign": () => "s".repeat(86),
        },
        "nsh-extra": { "Push.available": () => false },
      },
    };
  }

  test("signs in through the loopback redirect", async () => {
    const calls = { listen: 0, pages: [] as unknown[], bodies: [] as string[] };
    const app = await open("./App.tsx", desktop(calls));
    await app.waitFor("id:server");
    await app.type("id:server", "salon.example.com");
    await app.press("id:sign-in");
    await app.waitFor("text:Lucía Martín");

    expect(calls.listen).toBe(1);
    const authorize = new URL(app.openedUrls()[0] ?? "");
    expect(authorize.origin + authorize.pathname).toBe(`${server}/api/auth/oauth2/authorize`);
    expect(authorize.searchParams.get("redirect_uri")).toBe(redirect);
    expect(authorize.searchParams.get("client_id")).toBe("sob-app");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    // The exchange names the same redirect URI, as the API requires.
    const exchange = new URLSearchParams(calls.bodies[0] ?? "");
    expect(exchange.get("redirect_uri")).toBe(redirect);
    expect(exchange.get("code")).toBe("the-code");
    // The browser's page after the redirect is in the app's language.
    expect(calls.pages[0]).toEqual({
      title: "Nileo",
      done: "Ya has iniciado sesión. Vuelve a Nileo para seguir.",
      invalid:
        "Esta página no es de un inicio de sesión de Nileo en curso. Vuelve a la app e inténtalo de nuevo.",
    });
  });

  test("says so when no browser opens the sign-in page", async () => {
    const calls = { listen: 0, pages: [] as unknown[], bodies: [] as string[] };
    const app = await open("./App.tsx", { ...desktop(calls), locale: "en-US" });
    await app.failOpenUrls(`${server}/*`);
    await app.waitFor("id:server");
    await app.type("id:server", "salon.example.com");
    await app.press("id:sign-in");
    await app.waitFor("text:This device can't open the sign-in page.");
    // Nothing waits for a browser that never opened, and no code was traded.
    expect(calls.pages).toEqual([]);
    expect(calls.bodies).toEqual([]);
  });
});

describe("shell robustness", () => {
  test("a disconnected device goes back to sign-in and says why", async () => {
    const app = await open(
      "./App.tsx",
      options([], {
        status: 404,
        body: { error: { code: "not_found", message: "Device disconnected" } },
      }),
    );
    await app.waitFor("id:signed-out-notice");
    expect(app.texts()).toContain(
      "Este dispositivo se ha desconectado de Nileo. Vuelve a iniciar sesión para seguir.",
    );
    await app.waitFor("id:server");
  });

  test("an account without access is told so", async () => {
    const app = await open(
      "./App.tsx",
      options([], {
        status: 403,
        body: { error: { code: "forbidden", message: "Device access denied" } },
      }),
    );
    await app.waitFor("id:signed-out-notice");
    expect(app.texts()).toContain(
      "Tu cuenta ya no tiene acceso a este centro. Si es un error, habla con quien gestiona el salón.",
    );
  });

  test("coming back to the front checks the device again", async () => {
    let revoked = false;
    let checks = 0;
    const app = await open(
      "./App.tsx",
      options([], () => {
        checks += 1;
        return revoked
          ? { status: 404, body: { error: { code: "not_found", message: "x" } } }
          : tokenOk;
      }),
    );
    await app.waitFor("text:Lucía Martín");
    const before = checks;
    revoked = true;
    await app.setLifecycle("background");
    await app.setLifecycle("active");
    await app.waitFor("id:signed-out-notice");
    expect(checks).toBeGreaterThan(before);
  });

  test("a refused proof keeps the device and asks to check the clock", async () => {
    let forgot = false;
    const app = await open("./App.tsx", {
      ...options([], {
        status: 401,
        body: { error: { code: "unauthorized", message: "Invalid device proof" } },
      }),
      modules: {
        "citame-native": {
          "DeviceKey.sign": () => "s".repeat(86),
          "DeviceKey.forget": () => {
            forgot = true;
          },
        },
        "nsh-extra": { "Push.available": () => false },
      },
    });
    await app.waitFor(
      "text:Nileo no ha aceptado este dispositivo: revisa la fecha y hora del dispositivo y vuelve a intentarlo.",
    );
    expect(app.count("id:signed-out-notice")).toBe(0);
    expect(app.storage()["citame.account"]).toBeDefined();
    expect(forgot).toBe(false);
  });

  test("signs the proof again on the server's clock when the device's is off", async () => {
    // The server's clock is ten minutes ahead of the device's (the test clock).
    const serverNow = new Date("2026-12-09T08:10:00Z");
    const issued: number[] = [];
    const app = await open(
      "./App.tsx",
      options([], (request) => {
        const issuedAt = Number(JSON.parse(request.body ?? "{}").issuedAt);
        issued.push(issuedAt);
        return Math.abs(serverNow.getTime() / 1000 - issuedAt) > 120
          ? {
              status: 401,
              headers: { date: serverNow.toUTCString() },
              body: { error: { code: "unauthorized", message: "Invalid device proof" } },
            }
          : tokenOk;
      }),
    );
    await app.waitFor("text:Lucía Martín");
    expect(issued.length).toBe(2);
    expect(Math.abs((issued[1] ?? 0) - serverNow.getTime() / 1000)).toBeLessThan(5);
    expect(app.count("id:connection-banner")).toBe(0);
  });

  test("signing out forgets the device even when its key cannot sign", async () => {
    let signatures = 0;
    const app = await open("./App.tsx", {
      ...options(),
      platform: "macos" as const,
      width: 1100,
      height: 800,
      modules: {
        "citame-native": {
          "DeviceKey.sign": () => {
            signatures += 1;
            if (signatures > 1) throw new Error("key unavailable");
            return "s".repeat(86);
          },
        },
        "nsh-extra": { "Push.available": () => false },
      },
    });
    await app.waitFor("text:Lucía Martín");
    await app.press("role:tab[Más]");
    await app.waitFor("id:sign-out");
    app.onDialog(() => "Cerrar sesión");
    await app.press("id:sign-out");
    await app.waitFor("id:server");
    expect(app.storage()["citame.account"]).toBeUndefined();
  });

  test("shows when the device is offline, and clears once it is back", async () => {
    const app = await open("./App.tsx", options());
    await app.waitFor("text:Lucía Martín");
    expect(app.count("id:connection-banner")).toBe(0);
    await app.setNetworkState({ kind: "none" });
    await app.waitFor("text:Sin conexión. Lo que ves puede no estar al día.");
    await app.setNetworkState({ kind: "wifi" });
    await app.waitUntil(() => app.count("id:connection-banner") === 0);
  });

  test("says when the salon's Nileo can't be reached, with a retry", async () => {
    let down = false;
    const app = await open(
      "./App.tsx",
      options([], () => (down ? { error: "connection refused" } : tokenOk)),
    );
    await app.waitFor("text:Lucía Martín");
    down = true;
    await app.setLifecycle("background");
    await app.setLifecycle("active");
    await app.waitFor("text:Ahora mismo no se puede conectar con Nileo.");
    down = false;
    await app.press("id:connection-retry");
    await app.waitUntil(() => app.count("id:connection-banner") === 0);
  });

  test("a page that crashes shows a retry screen instead of the app going down", async () => {
    const app = await open("./src/ui/RecoveryHarness.tsx", { locale: "es-ES" });
    await app.waitFor("id:route-crash");
    expect(app.texts()).toContain("Algo ha fallado en esta pantalla");
    await app.press("id:crash-retry");
    await app.waitFor("text:Page content");
  });

  test("the crash screen can leave the page", async () => {
    const app = await open("./src/ui/RecoveryHarness.tsx", { locale: "en-US" });
    await app.waitFor("id:crash-back");
    await app.press("id:crash-back");
    await app.waitFor("text:Previous page");
  });
});
