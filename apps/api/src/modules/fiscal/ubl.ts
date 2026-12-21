import type { FiscalInvoice } from "@sob/contracts";
import { formatAmount, xml } from "./verifactu";

export function ublDocument(invoice: FiscalInvoice, originalDate?: string) {
  const { recipient, issuer, kind, lines, breakdown } = invoice;
  if (!recipient || kind === "F2" || kind === "R5") throw Error("Full invoice required");
  const credit = kind === "R1";
  const root = credit ? "CreditNote" : "Invoice";
  const sign = credit ? -1 : 1;
  const money = (tag: string, n: number) =>
    `<cbc:${tag} currencyID="EUR">${formatAmount(sign * n)}</cbc:${tag}>`;
  const party = (role: string, p: typeof issuer) => `<cac:Accounting${role}Party><cac:Party>
 <cac:PartyName><cbc:Name>${xml(p.name)}</cbc:Name></cac:PartyName>
 <cac:PostalAddress><cac:AddressLine><cbc:Line>${xml(p.address)}</cbc:Line></cac:AddressLine><cac:Country><cbc:IdentificationCode>ES</cbc:IdentificationCode></cac:Country></cac:PostalAddress>
 <cac:PartyLegalEntity><cbc:RegistrationName>${xml(p.name)}</cbc:RegistrationName><cbc:CompanyID>${xml(p.taxId)}</cbc:CompanyID></cac:PartyLegalEntity>
 </cac:Party></cac:Accounting${role}Party>`;
  const tax = (rate: number, exemption: string | undefined, detail: boolean) => {
    const code = rate > 0 ? "S" : exemption ? "E" : "O";
    const scheme = invoice.taxRegime === "iva" ? "VAT" : invoice.taxRegime.toUpperCase();
    return `<cbc:ID>${code}</cbc:ID>${code === "O" ? "" : `<cbc:Percent>${formatAmount(rate)}</cbc:Percent>`}${detail && rate === 0 ? `<cbc:TaxExemptionReason>${xml(exemption ?? "N1")}</cbc:TaxExemptionReason>` : ""}<cac:TaxScheme><cbc:ID>${scheme}</cbc:ID></cac:TaxScheme>`;
  };
  const net = invoice.totalCents - invoice.taxCents;
  const quantityTag = credit ? "CreditedQuantity" : "InvoicedQuantity";
  return `<?xml version="1.0" encoding="UTF-8"?>
<${root} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${root}-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2">
<cbc:UBLVersionID>2.1</cbc:UBLVersionID>
<cbc:ID>${xml(invoice.number)}</cbc:ID><cbc:IssueDate>${invoice.issueDate}</cbc:IssueDate>
<cbc:${root}TypeCode>${credit ? "381" : "380"}</cbc:${root}TypeCode>
<cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>
${invoice.corrects ? `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${xml(invoice.corrects)}</cbc:ID>${originalDate ? `<cbc:IssueDate>${xml(originalDate)}</cbc:IssueDate>` : ""}</cac:InvoiceDocumentReference></cac:BillingReference>` : ""}
${party("Supplier", issuer)}${party("Customer", recipient)}
<cac:TaxTotal>${money("TaxAmount", invoice.taxCents)}
${breakdown.map((b) => `<cac:TaxSubtotal>${money("TaxableAmount", b.baseCents)}${money("TaxAmount", b.taxCents)}<cac:TaxCategory>${tax(b.taxBasisPoints, b.exemption, true)}</cac:TaxCategory></cac:TaxSubtotal>`).join("")}</cac:TaxTotal>
<cac:LegalMonetaryTotal>${money("LineExtensionAmount", net)}${money("TaxExclusiveAmount", net)}${money("TaxInclusiveAmount", invoice.totalCents)}${money("PrepaidAmount", invoice.totalCents)}${money("PayableAmount", 0)}</cac:LegalMonetaryTotal>
${lines
  .map((l, i) => {
    const base = l.amountCents - l.taxCents;
    const qty = Math.abs(l.quantity);
    if (!qty) throw Error("Missing invoice quantity");
    return `<cac:${root}Line><cbc:ID>${i + 1}</cbc:ID><cbc:${quantityTag} unitCode="C62">${qty}</cbc:${quantityTag}>${money("LineExtensionAmount", base)}
<cac:Item><cbc:Name>${xml(l.description)}</cbc:Name><cac:ClassifiedTaxCategory>${tax(l.taxBasisPoints, l.exemption, false)}</cac:ClassifiedTaxCategory></cac:Item>
<cac:Price>${money("PriceAmount", base)}<cbc:BaseQuantity unitCode="C62">${qty}</cbc:BaseQuantity></cac:Price></cac:${root}Line>`;
  })
  .join("")}</${root}>`;
}
