import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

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
} = {}) {
  const bindings = { ...extraBindings, NILEO_CENTRES: JSON.stringify(centres) };
  for (const [id, secret] of Object.entries(secrets))
    bindings["CENTRE_" + id.toUpperCase()] = JSON.stringify(secret);
  const options = () =>
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      modules: true,
      script: worker,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      cf: false,
      durableObjects: { SALONS: { className: "Salon", useSQLite: true } },
      images: images ? config.images : undefined,
      resourcePersistencePath: persist,
      bindings,
      outboundService: outboundService ?? (async () => new Response(null, { status: 502 })),
      serviceBindings: {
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
export { manifest, credentials };
