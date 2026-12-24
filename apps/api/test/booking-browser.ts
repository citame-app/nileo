/** Loopback-only test server. Neither the mailbox nor the bank simulator ships in the API. */
import { service } from "@sob/db";
import { actor, seedFixtures, setupApiTest } from "./helpers";
import { redsysSignature } from "../src/payments/redsys";
import { RECURRING_FIXTURE } from "./recurring-values";
const key = process.env.BOOKING_FIXTURE_KEY;
const consumer = process.env.BOOKING_CONSUMER;
if (process.env.NODE_ENV !== "test" || !key || !consumer)
  throw new Error("Run the booking E2E command");
for (const url of [process.env.DATABASE_URL, process.env.VALKEY_URL])
  if (url && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname))
    throw new Error("Only local test infrastructure is supported");
const inbox = new Map<string, string>();
const address = "http://127.0.0.1:4392";
const secret = RECURRING_FIXTURE.secret;
const t = await setupApiTest({
  dbSuffix: "elements_browser",
  env: {
    BETTER_AUTH_URL: address,
    TRUSTED_ORIGINS: "http://localhost:3000",
    NOTIFY_PUBLIC_URL: address,
    NILEO_BOOKING_ORIGINS: "http://127.0.0.1:4391," + address,
    PAYMENT_PROVIDER: "redsys",
    REDSYS_MERCHANT_CODE: "999008881",
    REDSYS_TERMINAL: "001",
    REDSYS_SECRET_KEY: secret,
    REDSYS_ENVIRONMENT: "test",
    REDSYS_BIZUM_ENABLED: "true",
  },
  deps: {
    turnstileFetch: async (_url, init) =>
      Response.json({
        success: String(init.body) === "secret=local_test_secret&response=local_test_token",
        hostname: "127.0.0.1",
        action: "nileo_booking",
      }),
    emailProvider: {
      async send(message) {
        const code = message.text.match(/\b\d{6}\b/)?.[0];
        if (code) inbox.set(message.to, code);
        return { messageId: crypto.randomUUID() };
      },
    },
  },
});
await t.reset();
await seedFixtures(t.db);
const owner = await actor(t, "owner", "owner@example.test");
await t.db.update(service).set({ currency: "EUR" });
const hostname = "127.0.0.1";
const api = Bun.serve({
  hostname,
  port: 4390,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/owner" || url.pathname === "/code" || url.pathname === "/settle") {
      if (request.headers.get("x-fixture-key") !== key) return new Response(null, { status: 403 });
      if (url.pathname === "/owner") return new Response(owner.cookie);
      if (url.pathname === "/code") {
        const code = inbox.get(url.searchParams.get("email") ?? "");
        return new Response(code, { status: code ? 200 : 404 });
      }
      const fields = (await request.json()) as Record<string, string>;
      const raw = fields.Ds_MerchantParameters!;
      const params = JSON.parse(Buffer.from(raw, "base64url").toString());
      const order = params.DS_MERCHANT_ORDER;
      if (fields.Ds_Signature !== redsysSignature(secret, order, raw))
        return new Response(null, { status: 400 });
      const payload = Buffer.from(
        JSON.stringify({
          Ds_Order: order,
          Ds_Amount: params.DS_MERCHANT_AMOUNT,
          Ds_Currency: "978",
          Ds_MerchantCode: "999008881",
          Ds_Terminal: "1",
          Ds_Response: "0000",
          Ds_TransactionType: "0",
        }),
      ).toString("base64url");
      return t.app.request("/payments/redsys/notify", {
        method: "POST",
        body: new URLSearchParams({
          Ds_MerchantParameters: payload,
          Ds_SignatureVersion: "HMAC_SHA512_V2",
          Ds_Signature: redsysSignature(secret, order, payload),
        }),
      });
    }
    return t.app.fetch(request);
  },
});
const example = (
  await Bun.file(consumer + "/node_modules/@nileo/booking/examples/index.html").text()
).replace("https://agenda.example.com", address);
const sites = [4391, 4393].map((port) =>
  Bun.serve({
    hostname,
    port,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/examples/index.html")
        return new Response(example, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      if (path === "/dist/booking.js") return new Response(Bun.file(consumer + "/booking.js"));
      if (path === "/booking.js" || path === "/consumer.js")
        return new Response(Bun.file(consumer + path));
      return new Response(
        `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Consumer</title><style>body{margin:0;padding:12px;background:#f8f6f1}nileo-booking{--nileo-accent:#603f79}</style><script type="module" src="${path === "/browser" ? "/booking.js" : "/consumer.js"}"></script><nileo-booking base-url="${address}" locale="en"><strong slot="brand">Studio demo</strong></nileo-booking></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    },
  }),
);
process.on("SIGTERM", async () => {
  for (const server of [api, ...sites]) await server.stop(true);
  await t.close();
  process.exit(0);
});
