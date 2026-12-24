import { fiscalEnvironment, fiscalPlatform } from "./context";
import { readCapped } from "../../outbound";
import { managedPath, credentials as loadCredentials } from "./vault";

import { taxIdSchema } from "@sob/contracts";
import { type Database, fiscalInvoice, fiscalAction } from "@sob/db";
import { DOMParser, type Element } from "@xmldom/xmldom";
import { eq, sql } from "drizzle-orm";
import { aeatDate, xml } from "./verifactu";

type Invoice = typeof fiscalInvoice.$inferSelect;
type Mode = "test" | "production";
const ns =
  "https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/";
const soap = "http://schemas.xmlsoap.org/soap/envelope/";
const responseNs = ns + "RespuestaSuministro.xsd";
const info = ns + "SuministroInformacion.xsd";

export function deliveryConfig() {
  const e = fiscalEnvironment();
  const mode = e.NILEO_VERIFACTU;
  if (!mode || mode === "off") return null;
  if (e.NILEO_LOCAL_SIGNING === "true") throw Error("Choose local signing or transmission");
  if (mode !== "test" && mode !== "production") throw Error("Invalid NILEO_VERIFACTU");
  return credentials(mode);
}
export function localConfig() {
  if (fiscalEnvironment().NILEO_LOCAL_SIGNING !== "true") return null;
  if (deliveryConfig()) throw Error("Conflicting modes");
  return credentials("off");
}
function credentials<T extends Mode | "off">(mode: T) {
  const e = fiscalEnvironment();

  function field(key: string, max: number) {
    const value = e[key]?.trim();
    if (!value || value.length > max || Array.from(value).some((c) => c.charCodeAt(0) < 32))
      throw Error("Invalid " + key);
    return value;
  }
  return {
    mode,
    issuer: taxIdSchema.parse(field("NILEO_FISCAL_ISSUER", 20)),
    cert: e.NILEO_AEAT_CERT || e.NILEO_AEAT_KEY ? field("NILEO_AEAT_CERT", 512) : managedPath(),
    key: e.NILEO_AEAT_CERT || e.NILEO_AEAT_KEY ? field("NILEO_AEAT_KEY", 512) : managedPath(),
    software: {
      name: "Nileo",
      id: "CT",
      version: field("NILEO_FISCAL_VERSION", 50),
      vendorTaxId: taxIdSchema.parse(field("NILEO_VENDOR_NIF", 20)),
      vendorName: field("NILEO_VENDOR_NAME", 120),
      installation: field("NILEO_INSTALLATION", 100),
    },
  };
}
type Config = NonNullable<ReturnType<typeof deliveryConfig>>;
export function envelope(i: Pick<Invoice, "issuerName" | "issuerTaxId" | "aeatPayload">) {
  return `<s:Envelope xmlns:s="${soap}" xmlns:lr="${ns}SuministroLR.xsd" xmlns:sum1="${info}"><s:Body><lr:RegFactuSistemaFacturacion><lr:Cabecera><sum1:ObligadoEmision><sum1:NombreRazon>${xml(i.issuerName)}</sum1:NombreRazon><sum1:NIF>${xml(i.issuerTaxId)}</sum1:NIF></sum1:ObligadoEmision></lr:Cabecera><lr:RegistroFactura>${i.aeatPayload}</lr:RegistroFactura></lr:RegFactuSistemaFacturacion></s:Body></s:Envelope>`;
}
function child(parent: Element, name: string, uri = responseNs) {
  const items = Array.from(parent.childNodes).filter(
    (node): node is Element =>
      node.nodeType === 1 &&
      (node as Element).localName === name &&
      (node as Element).namespaceURI === uri,
  );
  if (items.length !== 1 || !items[0]) throw Error("Missing or repeated AEAT element " + name);
  return items[0];
}
export function parseReply(
  raw: string,
  i: Pick<Invoice, "fullNumber" | "issuerTaxId" | "issueDate">,
  operation = "Alta",
) {
  if (raw.length > 512000 || /<!DOCTYPE|<!ENTITY/i.test(raw)) throw Error("Invalid AEAT XML");
  const root = new DOMParser({
    onError() {
      throw Error("Invalid AEAT XML");
    },
  }).parseFromString(raw, "application/xml").documentElement;
  if (!root || root.namespaceURI !== soap || root.localName !== "Envelope")
    throw Error("Expected SOAP");
  const reply = child(child(root, "Body", soap), "RespuestaRegFactuSistemaFacturacion");
  const line = child(reply, "RespuestaLinea");
  const id = child(line, "IDFactura");
  if (
    child(id, "IDEmisorFactura", info).textContent !== i.issuerTaxId ||
    child(id, "NumSerieFactura", info).textContent !== i.fullNumber ||
    child(id, "FechaExpedicionFactura", info).textContent !== aeatDate(i.issueDate) ||
    child(child(line, "Operacion"), "TipoOperacion", info).textContent !== operation
  )
    throw Error("Unrelated AEAT response");
  const seconds = child(reply, "TiempoEsperaEnvio").textContent;
  if (!seconds || !/^\d{1,4}$/.test(seconds)) throw Error("Invalid AEAT wait");
  const wait = Number(seconds);
  const status = child(line, "EstadoRegistro").textContent;
  if (!status || !["Correcto", "Incorrecto", "AceptadoConErrores"].includes(status))
    throw Error("Unknown AEAT result");
  const accepted = status === "Correcto";
  if (
    accepted &&
    (child(reply, "EstadoEnvio").textContent !== "Correcto" ||
      !child(reply, "CSV").textContent?.trim())
  )
    throw Error("Incomplete receipt");
  const duplicate = line.getElementsByTagNameNS(responseNs, "RegistroDuplicado").length > 0;
  if (duplicate && accepted) throw Error("Contradictory duplicate result");
  return { wait, status, accepted, duplicate };
}
export async function sendFiscalRecord(config: Config, body: string) {
  const host = config.mode === "test" ? "prewww1.aeat.es" : "www1.agenciatributaria.gob.es";
  const target = "https://" + host + "/wlpl/TIKE-CONT/ws/SistemaFacturacion/VerifactuSOAP";
  const options: RequestInit = {
    method: "POST",
    body,
    redirect: "error",
    signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: '""' },
  };
  const platform = fiscalPlatform.getStore();
  if (platform && !platform.aeat) throw Error("Missing AEAT mTLS binding");
  const res = platform?.aeat
    ? await platform.aeat(target, options)
    : await fetch(target, {
        ...options,
        tls: { ...(await loadCredentials(config)), rejectUnauthorized: true },
      });
  if (!res.ok) throw Error("AEAT HTTP " + res.status);
  const xml = await readCapped(res, 2_048_000);
  if (xml === null) throw Error("Oversized AEAT reply");
  return xml;
}
export async function deliver(db: Database, config: Config, post = sendFiscalRecord) {
  const [job] = await db.execute<{ invoice_id: string; attempts: number; sequence: number }>(sql`
 UPDATE fiscal_delivery SET attempts=attempts+1,next_attempt=now()+interval '2 minutes'
 WHERE sequence=(SELECT min(sequence) FROM fiscal_delivery WHERE finished_at IS NULL)
 AND finished_at IS NULL AND next_attempt<=now() AND environment=${config.mode}
 AND NOT EXISTS(SELECT 1 FROM fiscal_delivery WHERE finished_at IS NOT NULL AND next_attempt>now())
 RETURNING invoice_id, attempts, sequence`);
  if (!job) return;
  const [invoice] = await db
    .select()
    .from(fiscalInvoice)
    .where(eq(fiscalInvoice.id, job.invoice_id));
  if (!invoice || invoice.issuerTaxId !== config.issuer || invoice.aeatStatus !== "pending")
    throw Error("Fiscal configuration mismatch");
  const [action] = await db
    .select()
    .from(fiscalAction)
    .where(eq(fiscalAction.sequence, job.sequence));
  if (action && action.invoiceId !== invoice.id) throw Error("Mismatched action");
  const cancel = action?.operation === "cancel";
  const raw = await post(
    config,
    envelope({ ...invoice, aeatPayload: action?.payload ?? invoice.aeatPayload }),
  );
  const result = parseReply(raw, invoice, cancel ? "Anulacion" : "Alta");
  await db.transaction(async (tx) => {
    const done =
      await tx.execute(sql`UPDATE fiscal_delivery SET response=${raw},finished_at=now(),outcome=${result.status},next_attempt=now()+${result.wait}*interval '1 second'
 WHERE sequence=${job.sequence} AND attempts=${job.attempts} AND finished_at IS NULL RETURNING invoice_id`);
    if (!done.length) return;
    await tx
      .update(fiscalInvoice)
      .set({
        aeatResponse: raw,
        aeatStatus: result.accepted
          ? cancel
            ? "cancelled"
            : "accepted"
          : result.status === "Incorrecto" && !result.duplicate
            ? "rejected"
            : "review",
      })
      .where(eq(fiscalInvoice.id, invoice.id));
  });
}
