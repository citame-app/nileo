import { fiscalEnvironment } from "./context";
import { createHash } from "node:crypto";
import { fiscalJournal, fiscalSettings, fiscalInvoice } from "@sob/db";
import { asc, desc, eq, gt, sql } from "drizzle-orm";
import type { Tx } from "../../tx";
import { localConfig } from "./delivery";
import { xml, recordTimestamp } from "./verifactu";

const codes: Record<string, string> = {
  start: "01",
  restored: "07",
  invoiceCheck: "03",
  invoiceError: "04",
  eventCheck: "05",
  eventError: "06",
  stop: "02",
  "invoice-export": "08",
  export: "09",
  summary: "10",
  settings: "90",
  issue: "90",
};
const tag = (name: string, value: string | number) =>
  `<sf:${name}>${xml(String(value))}</sf:${name}>`;
export async function journal(
  tx: Tx,
  event:
    | "restored"
    | "invoiceCheck"
    | "invoiceError"
    | "eventCheck"
    | "eventError"
    | "issue"
    | "settings"
    | "export"
    | "start"
    | "stop"
    | "summary"
    | "invoice-export",
  at: Date,
  record?: { id: string; payload: string },
  actor?: string,
  detail = "",
) {
  const config = localConfig();
  if (!config) return;
  const { signFiscalXml } = await import("./signature");
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('fiscal-journal',0))`);
  const [last] = await tx
    .select({
      hash: fiscalJournal.hash,
      position: fiscalJournal.position,
      event: fiscalJournal.event,
      at: fiscalJournal.occurredAt,
    })
    .from(fiscalJournal)
    .orderBy(desc(fiscalJournal.position))
    .limit(1);
  const position = (last?.position ?? 0) + 1;
  const digest = (s: string) => createHash("sha256").update(s).digest("hex").toUpperCase();
  const signedRecord = record
    ? await signFiscalXml(
        record.payload.replace(
          "<sum1:RegistroAlta>",
          '<sum1:RegistroAlta xmlns:sum1="https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/SuministroInformacion.xsd">',
        ),
        config,
      )
    : null;
  const [owner] = await tx.select().from(fiscalSettings).limit(1);
  const name =
    owner?.taxId === config.issuer ? owner.legalName : fiscalEnvironment().NILEO_FISCAL_ISSUER_NAME;
  if (!name) throw Error("Missing fiscal issuer name");
  const sw = config.software;
  const stamp = recordTimestamp(at);
  const code = codes[event]!;
  const hash = digest(
    `NIF=${sw.vendorTaxId}&ID=&IdSistemaInformatico=${sw.id}&Version=${sw.version}&NumeroInstalacion=${sw.installation}&NIF=${config.issuer}&TipoEvento=${code}&HuellaEvento=${last?.hash ?? ""}&FechaHoraHusoGenEvento=${stamp}`,
  );
  const previous = last
    ? `<sf:EventoAnterior>${tag("TipoEvento", codes[last.event]!)}${tag("FechaHoraHusoGenEvento", recordTimestamp(last.at))}${tag("HuellaEvento", last.hash)}</sf:EventoAnterior>`
    : tag("PrimerEvento", "S");
  const structured = [
    "invoiceCheck",
    "invoiceError",
    "eventCheck",
    "eventError",
    "summary",
  ].includes(event);
  const info = signedRecord ? digest(signedRecord) : structured ? "" : detail;
  const source = [
    '<sf:RegistroEvento xmlns:sf="https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/EventosSIF.xsd"><sf:IDVersion>1.0</sf:IDVersion><sf:Evento><sf:SistemaInformatico>',
    tag("NombreRazon", sw.vendorName),
    tag("NIF", sw.vendorTaxId),
    tag("NombreSistemaInformatico", sw.name),
    tag("IdSistemaInformatico", sw.id),
    tag("Version", sw.version),
    tag("NumeroInstalacion", sw.installation),
    tag("TipoUsoPosibleSoloVerifactu", "N"),
    tag("TipoUsoPosibleMultiOT", "N"),
    tag("IndicadorMultiplesOT", "N"),
    "</sf:SistemaInformatico><sf:ObligadoEmision>",
    tag("NombreRazon", name),
    tag("NIF", config.issuer),
    "</sf:ObligadoEmision>",
    tag("FechaHoraHusoGenEvento", stamp),
    tag("TipoEvento", code),
    structured ? detail : "",
    tag(
      "OtrosDatosEvento",
      [event, info, signedRecord ? undefined : actor].filter(Boolean).join(" "),
    ),
    "<sf:Encadenamiento>",
    previous,
    "</sf:Encadenamiento>",
    tag("TipoHuella", "01"),
    tag("HuellaEvento", hash),
    "</sf:Evento></sf:RegistroEvento>",
  ].join("");
  const document = (await signFiscalXml(source, config))
    .replace("</sf:Evento>", "")
    .replace("</sf:RegistroEvento>", "</sf:Evento></sf:RegistroEvento>");
  await tx.insert(fiscalJournal).values({
    position,
    occurredAt: at,
    event,
    invoiceId: record?.id,
    previousHash: last?.hash ?? null,
    hash,
    document,
    signedRecord,
  });
}

export async function summarize(tx: Tx, at: Date, force = false) {
  if (!localConfig()) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('fiscal-journal',0))`);
  const fields = { position: fiscalJournal.position, at: fiscalJournal.occurredAt };
  const [last] = await tx
    .select(fields)
    .from(fiscalJournal)
    .where(eq(fiscalJournal.event, "summary"))
    .orderBy(desc(fiscalJournal.position))
    .limit(1);
  const start =
    last ??
    (await tx.select(fields).from(fiscalJournal).orderBy(asc(fiscalJournal.position)).limit(1))[0];
  if (!start || (!force && at.getTime() - start.at.getTime() < 355 * 60000)) return;
  const counts = await tx
    .select({ event: fiscalJournal.event, count: sql<number>`count(*)::int` })
    .from(fiscalJournal)
    .where(gt(fiscalJournal.position, last ? last.position - 1 : 0))
    .groupBy(fiscalJournal.event)
    .orderBy(asc(fiscalJournal.event));
  if (!counts.length) return;
  const groups = new Map<string, number>();
  for (const row of counts) {
    const code = codes[row.event]!;
    groups.set(code, (groups.get(code) ?? 0) + row.count);
  }
  const [total] = await tx
    .select({
      n: sql<number>`count(*)::int`,
      tax: sql<string>`coalesce(sum(${fiscalInvoice.taxCents}),0)`,
      gross: sql<string>`coalesce(sum(${fiscalInvoice.totalCents}),0)`,
    })
    .from(fiscalJournal)
    .innerJoin(fiscalInvoice, eq(fiscalJournal.invoiceId, fiscalInvoice.id))
    .where(gt(fiscalJournal.position, last?.position ?? 0));
  const summary = [
    "<sf:DatosPropiosEvento><sf:ResumenEventos>",
    ...[...groups].map(
      ([code, n]) =>
        `<sf:TipoEvento>${tag("TipoEvento", code)}${tag("NumeroDeEventos", n)}</sf:TipoEvento>`,
    ),
    tag("NumeroDeRegistrosFacturacionAltaGenerados", total!.n),
    tag("SumaCuotaTotalAlta", (Number(total!.tax) / 100).toFixed(2)),
    tag("SumaImporteTotalAlta", (Number(total!.gross) / 100).toFixed(2)),
    tag("NumeroDeRegistrosFacturacionAnulacionGenerados", 0),
    "</sf:ResumenEventos></sf:DatosPropiosEvento>",
  ].join("");
  await journal(tx, "summary", at, undefined, undefined, summary);
}

export async function auditJournal(tx: Tx, actor: string, invoicesValid: boolean) {
  const [result] = await tx.execute(
    sql`select count(*)::int as n, count(*) filter(where position<>ordinal or previous_hash is distinct from prior)::int as broken from (select position, previous_hash, row_number() over(order by position) ordinal,lag(hash) over(order by position) prior from fiscal_journal) j`,
  );
  const eventsValid = result?.broken === 0;
  for (const invoice of [true, false]) {
    const suffix = invoice ? "RegFacturacion" : "RegEvento";
    const check = "LanzamientoProcesoDeteccionAnomalias" + suffix;
    const flags = [
      "IntegridadHuellas",
      "IntegridadFirmas",
      "TrazabilidadCadena",
      "TrazabilidadFechas",
    ]
      .map((key) =>
        tag(
          "RealizadoProcesoSobre" + key + suffix,
          key === "TrazabilidadCadena" || (invoice && key === "IntegridadHuellas") ? "S" : "N",
        ),
      )
      .join("");
    await journal(
      tx,
      invoice ? "invoiceCheck" : "eventCheck",
      new Date(),
      undefined,
      actor,
      `<sf:DatosPropiosEvento><sf:${check}>${flags}</sf:${check}></sf:DatosPropiosEvento>`,
    );
    if (!(invoice ? invoicesValid : eventsValid)) {
      const error = "DeteccionAnomalias" + suffix;
      await journal(
        tx,
        invoice ? "invoiceError" : "eventError",
        new Date(),
        undefined,
        actor,
        `<sf:DatosPropiosEvento><sf:${error}>${tag("TipoAnomalia", invoice ? "03" : "06")}</sf:${error}></sf:DatosPropiosEvento>`,
      );
    }
  }
  return { invoicesValid, eventsValid, checked: result?.n };
}
