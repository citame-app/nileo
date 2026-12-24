import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const worker = await readFile(new URL("../" + config.main, import.meta.url), "utf8");
const manifest = ["madrid", "sevilla"].map((id) => ({
  id,
  origin: "https://" + id + ".example",
  mode: "active",
  generation: "initial",
}));
const credentials = Object.fromEntries(
  manifest.map(({ id }) => [
    id,
    {
      OWNER_EMAIL: "owner@example.com",
      OWNER_PASSWORD: randomBytes(24).toString("base64url"),
      BETTER_AUTH_SECRET: randomBytes(48).toString("base64url"),
      SALON_NAME: "Nileo " + id,
      SALON_TIMEZONE: "Europe/Madrid",
      AUTH_REQUIRE_EMAIL_VERIFICATION: "false",
      TRANSFER_TOKEN: randomBytes(36).toString("base64url"),
    },
  ]),
);

export function start({
  centres = manifest,
  persist,
  secrets = credentials,
  outboundService,
  extraBindings = {},
  services = {},
  images = false,
  assets = false,
  entry,
} = {}) {
  const bindings = { ...extraBindings, NILEO_CENTRES: JSON.stringify(centres) };
  for (const [id, secret] of Object.entries(secrets))
    bindings["CENTRE_" + id.toUpperCase()] = JSON.stringify(secret);
  const options = () =>
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      ...(entry
        ? {
            modules: [
              { type: "ESModule", path: "meter.mjs", contents: entry },
              { type: "ESModule", path: "worker.mjs", contents: worker },
            ],
          }
        : { modules: true, script: worker }),
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      cf: false,
      durableObjects: { SALONS: { className: "Salon", useSQLite: true } },
      images: images ? config.images : undefined,
      resourcePersistencePath: persist,
      bindings,
      outboundService: outboundService ?? (async () => new Response(null, { status: 502 })),
      assets: assets
        ? {
            directory: fileURLToPath(new URL("../dist/web/client", import.meta.url)),
            binding: config.assets.binding,
            run_worker_first: config.assets.run_worker_first,
            routerConfig: {
              has_user_worker: true,
              invoke_user_worker_ahead_of_assets: config.assets.run_worker_first,
            },
            assetConfig: { html_handling: config.assets.html_handling },
          }
        : undefined,
      serviceBindings: assets
        ? services
        : {
            ASSETS: async (req) => {
              if (new URL(req.url).pathname === "/favicon.svg")
                return new Response(
                  await readFile(new URL("../dist/web/client/favicon.svg", import.meta.url)),
                  { headers: { "content-type": "image/svg+xml" } },
                );
              return new Response(null, { status: 404 });
            },
            ...services,
          },
    });
  const mf = new Miniflare(options());
  async function loopback(id) {
    const { origin } = await mf.ready;
    assert.equal(new URL(origin).hostname, "127.0.0.1");
    centres = centres.map((c) => (c.id === id ? { ...c, origin } : c));
    bindings.NILEO_CENTRES = JSON.stringify(centres);
    await mf.setOptions({ ...options(), port: Number(new URL(origin).port) });
    return origin;
  }
  async function localOperator(id) {
    return (await loopback(id)) + "/_nileo/transfer";
  }
  function centre(id) {
    const { origin } = centres.find((c) => c.id === id);
    const secret = secrets[id];
    let session = "";
    async function request(path, { method = "GET", body, headers, cookie = session } = {}) {
      return mf.dispatchFetch(origin + path, {
        method,
        headers: {
          origin,
          cookie,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
      });
    }
    async function json(path, options, status = 200) {
      const response = await request(path, options);
      assert.equal(response.status, status, `${path}: ${response.status} instead of ${status}`);
      return response.json();
    }
    async function login() {
      const res = await request("/api/auth/sign-in/email", {
        method: "POST",
        body: {
          email: secret.OWNER_EMAIL,
          password: secret.OWNER_PASSWORD,
        },
      });
      assert.equal(res.status, 200);
      session = res.headers
        .getSetCookie()
        .map((line) => line.split(";")[0])
        .join("; ");
      assert.ok(session);
      return session;
    }
    return { request, json, login, origin, secret };
  }
  return { mf, centre, loopback, localOperator };
}
export { manifest, credentials, worker };

export async function setupCalendar(a) {
  const staff = await a.json(
    "/api/admin/staff-accounts",
    {
      method: "POST",
      body: {
        email: "staff@example.com",
        name: "Ana",
        password: a.secret.OWNER_PASSWORD,
      },
    },
    201,
  );
  const staffId = staff.staffId;
  assert.ok(staffId);
  const service = await a.json(
    "/api/admin/services",
    {
      method: "POST",
      body: {
        name: "Corte",
        durationMinutes: 30,
        bufferMinutes: 0,
        priceCents: 2500,
        staffIds: [staffId],
      },
    },
    201,
  );
  const date = new Date(Date.now() + 7 * 86400000);
  date.setUTCDate(date.getUTCDate() + ((8 - date.getUTCDay()) % 7));
  date.setUTCHours(10, 0, 0, 0);
  const day = date.toISOString().slice(0, 10);
  await a.json(`/api/admin/staff/${staffId}/working-hours`, {
    method: "PUT",
    body: {
      hours: [{ weekday: date.getUTCDay(), startTime: "08:00", endTime: "19:00" }],
    },
  });
  const availability = `/api/availability?date=${day}&staffId=${staffId}&serviceIds=${service.id}`;
  const startsAt = date.toISOString();
  const book = async () => {
    const r = await a.request("/api/appointments", {
      method: "POST",
      body: {
        staffId,
        startsAt,
        serviceIds: [service.id],
        client: { name: "Ada", email: "ada@example.com" },
      },
    });
    return { status: r.status, body: await r.json() };
  };
  return { availability, startsAt, staffId, serviceId: service.id, book };
}
