import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { start, credentials, manifest } from "./runtime.mjs";

const settings = {
  enabled: true,
  legalName: "Salón de Pruebas",
  taxId: "12345678Z",
  address: "Calle Mayor 1, 28013 Madrid",
  simplifiedSeries: "T",
  fullSeries: "F",
  rectifyingSeries: "R",
  environment: "test",
};
const issuer = {
  NILEO_FISCAL_ISSUER: settings.taxId,
  NILEO_VENDOR_NIF: "B12345674",
  NILEO_FISCAL_ISSUER_NAME: settings.legalName,
  NILEO_VENDOR_NAME: "Pruebas",
  NILEO_FISCAL_VERSION: "2027.1",
  NILEO_INSTALLATION: "test1",
};

async function checkout(a) {
  const created = await a.json(
    "/api/admin/commerce/checkouts",
    {
      method: "POST",
      body: {
        tipCents: 0,
        lines: [{ kind: "custom", description: "Corte", quantity: 1, unitAmountCents: 1210 }],
        idempotencyKey: crypto.randomUUID(),
      },
    },
    201,
  );
  const payment = {
    amountCents: 1210,
    method: "external_card",
    idempotencyKey: crypto.randomUUID(),
  };
  const path = "/api/admin/commerce/checkouts/" + created.id + "/payments";
  const pay = async () => {
    const r = await a.request(path, { method: "POST", body: payment });
    assert.ok(r.ok, "Payment failed: " + r.status);
    return r.json();
  };
  await Promise.all([pay(), pay()]);
  const { invoices } = await a.json("/api/admin/fiscal/checkouts/" + created.id);
  assert.equal(invoices.length, 1);
  assert.equal(invoices[0].totalCents, 1210);
  return invoices[0];
}

test("a sale paid twice with the same key produces one receipt and one invoice", async (t) => {
  const { mf, centre } = start();
  t.after(() => mf.dispose());
  const a = centre("madrid");
  await a.login();
  assert.equal((await a.json("/api/admin/fiscal/settings")).enabled, false);
  await a.json("/api/admin/fiscal/settings", { method: "PUT", body: settings });
  assert.equal((await checkout(a)).aeatStatus, "not_sent");
});

function signingCredentials(ec = false) {
  return execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      ...(ec ? ["ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"] : ["rsa:2048"]),
      "-nodes",
      "-subj",
      "/CN=Nileo Pruebas",
      "-days",
      "1",
      "-addext",
      "basicConstraints=CA:FALSE",
      "-keyout",
      "-",
      "-out",
      "-",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

test("the deployment check rejects unusable signing keys and an unnamed new issuer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nileo-signer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "secrets.json");
  const values = { ...credentials.madrid, ...issuer, NILEO_LOCAL_SIGNING: "true" };
  const pem = signingCredentials();
  async function check(centre, key) {
    await writeFile(
      file,
      JSON.stringify({
        NILEO_CENTRES: JSON.stringify([manifest[0]]),
        CENTRE_MADRID: JSON.stringify(centre),
        FISCAL_SIGNING_MADRID: key,
      }),
      { mode: 0o600 },
    );
    const result = spawnSync("bun", ["--no-env-file", "scripts/check-config.ts", file], {
      cwd: new URL("../", import.meta.url),
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    });
    assert.doesNotMatch(result.stdout + result.stderr, /BEGIN PRIVATE KEY|BEGIN CERTIFICATE/);
    return result.status;
  }
  assert.equal(await check(values, pem), 0);
  assert.equal(await check(values, signingCredentials(true)), 1);
  assert.equal(await check({ ...values, NILEO_FISCAL_ISSUER_NAME: undefined }, pem), 1);
});

test("a local signing key must match the configured certificate", async (t) => {
  const pair = signingCredentials();
  const certificate = pair.slice(pair.indexOf("-----BEGIN CERTIFICATE-----"));
  const key = signingCredentials().split("-----BEGIN CERTIFICATE-----")[0];
  const secrets = structuredClone(credentials);
  Object.assign(secrets.madrid, issuer, { NILEO_LOCAL_SIGNING: "true" });
  const { mf, centre } = start({
    secrets,
    extraBindings: { FISCAL_SIGNING_MADRID: key + certificate },
  });
  t.after(() => mf.dispose());
  assert.equal((await centre("madrid").request("/api/ready")).status, 503);
});

test("local signing uses only the centre's external certificate", async (t) => {
  const signingPem = signingCredentials();
  const secrets = structuredClone(credentials);
  Object.assign(secrets.madrid, issuer, { NILEO_LOCAL_SIGNING: "true" });
  const { mf, centre } = start({ secrets, extraBindings: { FISCAL_SIGNING_MADRID: signingPem } });
  t.after(() => mf.dispose());
  const a = centre("madrid"),
    b = centre("sevilla");
  await Promise.all([a.login(), b.login()]);
  const path = "/api/admin/fiscal/settings";
  const [yes, no] = await Promise.all([a.json(path), b.json(path)]);
  assert.equal(yes.localSigning, true);
  assert.ok(yes.certificate.fingerprint);
  assert.equal(no.localSigning, false);
  assert.equal(no.certificate, null);
  assert.equal(
    (await a.request("/api/admin/fiscal/certificate/transfer", { method: "POST", body: {} }))
      .status,
    409,
  );
  await a.json(path, { method: "PUT", body: settings });
  const invoice = await checkout(a);
  const record = await a.json("/api/admin/fiscal/invoices/" + invoice.id + "/record");
  assert.equal(record.status, "not_sent");
  assert.match(record.signedRecord, /SignedProperties/);
  assert.ok(record.signedRecord.includes(invoice.hash));
  const { events } = await a.json("/api/admin/fiscal/journal");
  assert.ok(events.length >= 3);
  assert.equal(events.at(-1).previousHash, events.at(-2).hash);
});

test(
  "the fiscal alarm records the matching SOAP receipt through the named binding",
  { timeout: 15000 },
  async (t) => {
    const secrets = structuredClone(credentials);
    Object.assign(secrets.madrid, issuer, { NILEO_VERIFACTU: "test" });
    const sent = Promise.withResolvers();
    let requests = 0;
    const { mf, centre } = start({
      secrets,
      services: {
        AEAT_MADRID: async (request) => {
          requests++;
          const body = await request.text();
          const number = body.match(/<sum1:NumSerieFactura>([^<]+)<\/sum1:NumSerieFactura>/)?.[1];
          const issue = body.match(
            /<sum1:FechaExpedicionFactura>([^<]+)<\/sum1:FechaExpedicionFactura>/,
          )?.[1];
          sent.resolve({ url: request.url, method: request.method, number, issue });
          const ns =
            "https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/";
          return new Response(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>
        <RespuestaRegFactuSistemaFacturacion xmlns="${ns}RespuestaSuministro.xsd" xmlns:i="${ns}SuministroInformacion.xsd">
        <CSV>TEST</CSV><TiempoEsperaEnvio>60</TiempoEsperaEnvio><EstadoEnvio>Correcto</EstadoEnvio>
        <RespuestaLinea><IDFactura><i:IDEmisorFactura>${settings.taxId}</i:IDEmisorFactura>
        <i:NumSerieFactura>${number}</i:NumSerieFactura><i:FechaExpedicionFactura>${issue}</i:FechaExpedicionFactura>
        </IDFactura><Operacion><i:TipoOperacion>Alta</i:TipoOperacion></Operacion><EstadoRegistro>Correcto</EstadoRegistro>
        </RespuestaLinea></RespuestaRegFactuSistemaFacturacion></s:Body></s:Envelope>`);
        },
      },
    });
    t.after(() => mf.dispose());
    const a = centre("madrid");
    await a.login();
    await a.json("/api/admin/fiscal/settings", { method: "PUT", body: settings });
    const invoice = await checkout(a);
    const event = await sent.promise;
    assert.equal(new URL(event.url).hostname, "prewww1.aeat.es");
    assert.equal(event.method, "POST");
    assert.equal(event.number, invoice.number);
    assert.equal(event.issue, invoice.issueDate.split("-").reverse().join("-"));
    await t.waitFor(
      async () => {
        const record = await a.json("/api/admin/fiscal/invoices/" + invoice.id + "/record");
        return record.status === "accepted";
      },
      { timeout: 5000, interval: 100 },
    );
    assert.equal(requests, 1);
  },
);

test("incomplete fiscal setup never falls back to unsigned invoices or another tenant's TLS binding", async (t) => {
  const secrets = structuredClone(credentials);
  Object.assign(secrets.madrid, issuer, { NILEO_VERIFACTU: "test" });
  Object.assign(secrets.sevilla, issuer, { NILEO_LOCAL_SIGNING: "true" });
  const { mf, centre } = start({
    secrets,
    services: { AEAT_SEVILLA: async () => new Response(null, { status: 500 }) },
  });
  t.after(() => mf.dispose());
  for (const name of ["madrid", "sevilla"])
    assert.equal((await centre(name).request("/api/ready")).status, 503);
});

test("fiscal declarations require access to that centre and a matching digest", async (t) => {
  const secrets = structuredClone(credentials);
  const pdf = "%PDF-1.7\nSynthetic declaration\n%%EOF";
  for (const id of ["madrid", "sevilla"]) {
    Object.assign(secrets[id], {
      NILEO_DECLARATION_PDF: "/_nileo/fiscal/" + id + ".pdf",
      NILEO_DECLARATION_SHA256: createHash("sha256").update(pdf).digest("hex"),
      NILEO_FISCAL_VERSION: issuer.NILEO_FISCAL_VERSION,
    });
  }
  const { mf, centre } = start({
    secrets,
    services: {
      ASSETS: async (req) =>
        new Response(new URL(req.url).pathname.endsWith("/madrid.pdf") ? pdf : pdf + "modified"),
    },
  });
  t.after(() => mf.dispose());
  const a = centre("madrid"),
    b = centre("sevilla");
  const path = "/api/admin/fiscal/declaration";
  assert.equal((await a.request(path)).status, 401);
  for (const url of [
    "/_nileo/fiscal/madrid.pdf",
    "/%5fnileo/fiscal/madrid.pdf",
    "//_nileo/fiscal/madrid.pdf",
  ]) {
    const res = await a.request(url);
    assert.ok(!(await res.text()).includes(pdf));
  }
  await Promise.all([a.login(), b.login()]);
  const response = await a.request(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/pdf");
  assert.equal(await response.text(), pdf);
  assert.equal((await b.request(path)).status, 404);
});
