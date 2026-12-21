import { createHash } from "node:crypto";

/**
 * VeriFactu record helpers (Real Decreto 1007/2023 and Orden HAC/1177/2024): the chained
 * fingerprint ("huella"), the AEAT verification QR address and the registration payload.
 */
export const FISCAL_TIME_ZONE = "Europe/Madrid";

/** Amounts as the AEAT expects them: dot decimals, two places. */
export function formatAmount(cents: number) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** ISO date (2026-12-06) as dd-mm-yyyy. */
export function aeatDate(isoDate: string) {
  const [y, m, d] = isoDate.split("-");
  return `${d}-${m}-${y}`;
}

/** Spanish calendar date of an instant. */
export function fiscalDate(at: Date, zone = FISCAL_TIME_ZONE) {
  return Temporal.Instant.fromEpochMilliseconds(at.getTime())
    .toZonedDateTimeISO(zone)
    .toPlainDate()
    .toString();
}

/** FechaHoraHusoGenRegistro: local Spanish time with its UTC offset, whole seconds. */
export function recordTimestamp(at: Date, zone = FISCAL_TIME_ZONE) {
  return Temporal.Instant.fromEpochMilliseconds(Math.floor(at.getTime() / 1000) * 1000)
    .toZonedDateTimeISO(zone)
    .toString({ timeZoneName: "never", fractionalSecondDigits: 0 });
}

export interface RecordFields {
  issuerTaxId: string;
  number: string;
  issueDate: string;
  kind: string;
  taxCents: number;
  totalCents: number;
  previousHash: string | null;
  timestamp: string;
}

/** SHA-256 of the registration record fields, chained to the previous record's hash. */
export function recordHash(r: RecordFields) {
  const text = [
    `IDEmisorFactura=${r.issuerTaxId}`,
    `NumSerieFactura=${r.number}`,
    `FechaExpedicionFactura=${aeatDate(r.issueDate)}`,
    `TipoFactura=${r.kind}`,
    `CuotaTotal=${formatAmount(r.taxCents)}`,
    `ImporteTotal=${formatAmount(r.totalCents)}`,
    `Huella=${r.previousHash ?? ""}`,
    `FechaHoraHusoGenRegistro=${r.timestamp}`,
  ].join("&");
  return createHash("sha256").update(text, "utf8").digest("hex").toUpperCase();
}

const QR_BASE = {
  production: "https://www2.agenciatributaria.gob.es/wlpl/TIKE-CONT/ValidarQR",
  test: "https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR",
} as const;

/** Address encoded in the invoice QR so the client can check it at the AEAT. */
export function verificationUrl(
  environment: keyof typeof QR_BASE,
  r: Pick<RecordFields, "issuerTaxId" | "number" | "issueDate" | "totalCents">,
) {
  const query = new URLSearchParams({
    nif: r.issuerTaxId,
    numserie: r.number,
    fecha: aeatDate(r.issueDate),
    importe: formatAmount(r.totalCents),
  });
  return `${QR_BASE[environment]}?${query.toString()}`;
}

export const xml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface BreakdownDetail {
  taxBasisPoints: number;
  baseCents: number;
  taxCents: number;
  /** Exemption cause of a 0 % rate (E1–E6); absent reports the base as not subject (N1). */
  exemption?: string;
}

/** VeriFactu `Impuesto`: 01 IVA, 02 IPSI (Ceuta and Melilla), 03 IGIC (Canary Islands). */
export const TAX_CODES = { iva: "01", ipsi: "02", igic: "03" } as const;
export type TaxRegimeCode = keyof typeof TAX_CODES;

/**
 * One `DetalleDesglose`. `ClaveRegimen` 01 (general regime) applies to IVA and IGIC; IPSI has no
 * regime key. Taxed bases are S1; exempt ones carry `OperacionExenta` instead of a
 * qualification; other 0 % bases are not subject (N1).
 */
export function breakdownDetail(regime: TaxRegimeCode, b: BreakdownDetail) {
  const lines = [
    "<sum1:DetalleDesglose>",
    `<sum1:Impuesto>${TAX_CODES[regime]}</sum1:Impuesto>`,
    ...(regime === "ipsi" ? [] : ["<sum1:ClaveRegimen>01</sum1:ClaveRegimen>"]),
  ];
  if (b.taxBasisPoints > 0)
    lines.push(
      "<sum1:CalificacionOperacion>S1</sum1:CalificacionOperacion>",
      `<sum1:TipoImpositivo>${formatAmount(b.taxBasisPoints)}</sum1:TipoImpositivo>`,
      `<sum1:BaseImponibleOimporteNoSujeto>${formatAmount(b.baseCents)}</sum1:BaseImponibleOimporteNoSujeto>`,
      `<sum1:CuotaRepercutida>${formatAmount(b.taxCents)}</sum1:CuotaRepercutida>`,
    );
  else
    lines.push(
      b.exemption && /^E[1-6]$/.test(b.exemption)
        ? `<sum1:OperacionExenta>${b.exemption}</sum1:OperacionExenta>`
        : "<sum1:CalificacionOperacion>N1</sum1:CalificacionOperacion>",
      `<sum1:BaseImponibleOimporteNoSujeto>${formatAmount(b.baseCents)}</sum1:BaseImponibleOimporteNoSujeto>`,
    );
  lines.push("</sum1:DetalleDesglose>");
  return lines.join("");
}

export interface PayloadInput extends RecordFields {
  correction?: "S" | "N";
  issuerName: string;
  description: string;
  recipient: { name: string; taxId: string } | null;
  /** Older callers omit it: IVA. */
  taxRegime?: TaxRegimeCode;
  breakdown: BreakdownDetail[];
  corrects: { number: string; issueDate: string } | null;
  previous: { number: string; issueDate: string } | null;
  software: {
    name: string;
    id: string;
    version: string;
    vendorTaxId: string;
    vendorName: string;
    installation?: string;
  };
}

/**
 * RegistroAlta of the AEAT submission service (SuministroLR). Kept with each invoice so it can
 * be sent once the salon's certificate is installed; it must be validated against the current
 * AEAT schema before submission is switched on.
 */
export function registrationPayload(p: PayloadInput) {
  const lines = [
    "<sum1:RegistroAlta>",
    "<sum1:IDVersion>1.0</sum1:IDVersion>",
    "<sum1:IDFactura>",
    `<sum1:IDEmisorFactura>${xml(p.issuerTaxId)}</sum1:IDEmisorFactura>`,
    `<sum1:NumSerieFactura>${xml(p.number)}</sum1:NumSerieFactura>`,
    `<sum1:FechaExpedicionFactura>${aeatDate(p.issueDate)}</sum1:FechaExpedicionFactura>`,
    "</sum1:IDFactura>",
    `<sum1:NombreRazonEmisor>${xml(p.issuerName)}</sum1:NombreRazonEmisor>`,
    ...(p.correction
      ? [
          "<sum1:Subsanacion>S</sum1:Subsanacion>",
          `<sum1:RechazoPrevio>${p.correction}</sum1:RechazoPrevio>`,
        ]
      : []),
    `<sum1:TipoFactura>${p.kind}</sum1:TipoFactura>`,
  ];
  if (p.kind.startsWith("R")) lines.push("<sum1:TipoRectificativa>I</sum1:TipoRectificativa>");
  if (p.corrects) {
    const tag = p.kind === "F3" ? "FacturasSustituidas" : "FacturasRectificadas";
    const item = p.kind === "F3" ? "IDFacturaSustituida" : "IDFacturaRectificada";
    lines.push(
      `<sum1:${tag}><sum1:${item}>`,
      `<sum1:IDEmisorFactura>${xml(p.issuerTaxId)}</sum1:IDEmisorFactura>`,
      `<sum1:NumSerieFactura>${xml(p.corrects.number)}</sum1:NumSerieFactura>`,
      `<sum1:FechaExpedicionFactura>${aeatDate(p.corrects.issueDate)}</sum1:FechaExpedicionFactura>`,
      `</sum1:${item}></sum1:${tag}>`,
    );
  }
  lines.push(`<sum1:DescripcionOperacion>${xml(p.description)}</sum1:DescripcionOperacion>`);
  if (p.recipient)
    lines.push(
      "<sum1:Destinatarios><sum1:IDDestinatario>",
      `<sum1:NombreRazon>${xml(p.recipient.name)}</sum1:NombreRazon>`,
      `<sum1:NIF>${xml(p.recipient.taxId)}</sum1:NIF>`,
      "</sum1:IDDestinatario></sum1:Destinatarios>",
    );
  lines.push("<sum1:Desglose>");
  for (const b of p.breakdown) lines.push(breakdownDetail(p.taxRegime ?? "iva", b));
  lines.push(
    "</sum1:Desglose>",
    `<sum1:CuotaTotal>${formatAmount(p.taxCents)}</sum1:CuotaTotal>`,
    `<sum1:ImporteTotal>${formatAmount(p.totalCents)}</sum1:ImporteTotal>`,
  );
  return lines.join("") + trailer(p, recordHash(p)) + "</sum1:RegistroAlta>";
}

type Cancellation = Pick<
  PayloadInput,
  "issuerTaxId" | "number" | "issueDate" | "previousHash" | "timestamp" | "previous" | "software"
>;
export function cancellationHash(p: Omit<Cancellation, "software" | "previous">) {
  return createHash("sha256")
    .update(
      [
        `IDEmisorFacturaAnulada=${p.issuerTaxId}`,
        `NumSerieFacturaAnulada=${p.number}`,
        `FechaExpedicionFacturaAnulada=${aeatDate(p.issueDate)}`,
        `Huella=${p.previousHash ?? ""}`,
        `FechaHoraHusoGenRegistro=${p.timestamp}`,
      ].join("&"),
      "utf8",
    )
    .digest("hex")
    .toUpperCase();
}
export function cancellationPayload(p: Cancellation, retry = false) {
  return `<sum1:RegistroAnulacion><sum1:IDVersion>1.0</sum1:IDVersion><sum1:IDFactura><sum1:IDEmisorFacturaAnulada>${xml(p.issuerTaxId)}</sum1:IDEmisorFacturaAnulada><sum1:NumSerieFacturaAnulada>${xml(p.number)}</sum1:NumSerieFacturaAnulada><sum1:FechaExpedicionFacturaAnulada>${aeatDate(p.issueDate)}</sum1:FechaExpedicionFacturaAnulada></sum1:IDFactura>${retry ? "<sum1:RechazoPrevio>S</sum1:RechazoPrevio>" : ""}${trailer(p, cancellationHash(p))}</sum1:RegistroAnulacion>`;
}
function trailer(p: Cancellation, hash: string) {
  const lines = ["<sum1:Encadenamiento>"];
  if (p.previous && p.previousHash)
    lines.push(
      "<sum1:RegistroAnterior>",
      `<sum1:IDEmisorFactura>${xml(p.issuerTaxId)}</sum1:IDEmisorFactura>`,
      `<sum1:NumSerieFactura>${xml(p.previous.number)}</sum1:NumSerieFactura>`,
      `<sum1:FechaExpedicionFactura>${aeatDate(p.previous.issueDate)}</sum1:FechaExpedicionFactura>`,
      `<sum1:Huella>${p.previousHash}</sum1:Huella>`,
      "</sum1:RegistroAnterior>",
    );
  else lines.push("<sum1:PrimerRegistro>S</sum1:PrimerRegistro>");
  lines.push(
    "</sum1:Encadenamiento>",
    "<sum1:SistemaInformatico>",
    `<sum1:NombreRazon>${xml(p.software.vendorName)}</sum1:NombreRazon>`,
    `<sum1:NIF>${xml(p.software.vendorTaxId)}</sum1:NIF>`,
    `<sum1:NombreSistemaInformatico>${xml(p.software.name)}</sum1:NombreSistemaInformatico>`,
    `<sum1:IdSistemaInformatico>${xml(p.software.id)}</sum1:IdSistemaInformatico>`,
    `<sum1:Version>${xml(p.software.version)}</sum1:Version>`,
    `<sum1:NumeroInstalacion>${xml(p.software.installation ?? "1")}</sum1:NumeroInstalacion>`,
    "<sum1:TipoUsoPosibleSoloVerifactu>N</sum1:TipoUsoPosibleSoloVerifactu>",
    "<sum1:TipoUsoPosibleMultiOT>N</sum1:TipoUsoPosibleMultiOT>",
    "<sum1:IndicadorMultiplesOT>N</sum1:IndicadorMultiplesOT>",
    "</sum1:SistemaInformatico>",
    `<sum1:FechaHoraHusoGenRegistro>${p.timestamp}</sum1:FechaHoraHusoGenRegistro>`,
    "<sum1:TipoHuella>01</sum1:TipoHuella>",
    `<sum1:Huella>${hash}</sum1:Huella>`,
  );
  return lines.join("");
}
