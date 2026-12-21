import { describe, expect, test } from "bun:test";
import { spfeInvoice, spfeStatus } from "./spfe-doc";

const NS = "urn:oasis:names:specification:ubl:schema:xsd:";

/** The shape `ubl.ts` emits, for one line of 100.00 plus 21 % IVA. */
function source(root: "Invoice" | "CreditNote" = "Invoice", billing = "") {
  const credit = root === "CreditNote";
  const money = (tag: string, value: string) =>
    `<cbc:${tag} currencyID="EUR">${value}</cbc:${tag}>`;
  const party = (
    role: string,
    name: string,
    taxId: string,
  ) => `<cac:Accounting${role}Party><cac:Party>
 <cac:PartyName><cbc:Name>${name}</cbc:Name></cac:PartyName>
 <cac:PostalAddress><cac:AddressLine><cbc:Line>Calle Mayor 1, 2º, 28013 Madrid</cbc:Line></cac:AddressLine><cac:Country><cbc:IdentificationCode>ES</cbc:IdentificationCode></cac:Country></cac:PostalAddress>
 <cac:PartyLegalEntity><cbc:RegistrationName>${name}</cbc:RegistrationName><cbc:CompanyID>${taxId}</cbc:CompanyID></cac:PartyLegalEntity>
 </cac:Party></cac:Accounting${role}Party>`;
  const category = `<cbc:ID>S</cbc:ID><cbc:Percent>21.00</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<${root} xmlns="${NS}${root}-2" xmlns:cbc="${NS}CommonBasicComponents-2" xmlns:cac="${NS}CommonAggregateComponents-2">
<cbc:UBLVersionID>2.1</cbc:UBLVersionID>
<cbc:ID>B-7</cbc:ID><cbc:IssueDate>2026-12-20</cbc:IssueDate>
<cbc:${root}TypeCode>${credit ? "381" : "380"}</cbc:${root}TypeCode>
<cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>
${billing}
${party("Supplier", "Salón Sol &amp; Luna SL", "B12345674")}${party("Customer", "Cliente SL", "12345678Z")}
<cac:TaxTotal>${money("TaxAmount", "21.00")}
<cac:TaxSubtotal>${money("TaxableAmount", "100.00")}${money("TaxAmount", "21.00")}<cac:TaxCategory>${category}</cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>
<cac:LegalMonetaryTotal>${money("LineExtensionAmount", "100.00")}${money("TaxExclusiveAmount", "100.00")}${money("TaxInclusiveAmount", "121.00")}${money("PrepaidAmount", "121.00")}${money("PayableAmount", "0.00")}</cac:LegalMonetaryTotal>
<cac:${root}Line><cbc:ID>1</cbc:ID><cbc:${credit ? "Credited" : "Invoiced"}Quantity unitCode="C62">2</cbc:${credit ? "Credited" : "Invoiced"}Quantity>${money("LineExtensionAmount", "100.00")}
<cac:Item><cbc:Name>Corte</cbc:Name><cac:ClassifiedTaxCategory>${category}</cac:ClassifiedTaxCategory></cac:Item>
<cac:Price>${money("PriceAmount", "100.00")}<cbc:BaseQuantity unitCode="C62">2</cbc:BaseQuantity></cac:Price></cac:${root}Line></${root}>`;
}

const billing =
  "<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>A-3</cbc:ID><cbc:IssueDate>2026-12-01</cbc:IssueDate></cac:InvoiceDocumentReference></cac:BillingReference>";

describe("spfeInvoice", () => {
  test("states a full invoice with the AEAT profile, tax ids, address and regime key", () => {
    const out = spfeInvoice(source());
    expect(out).toContain("urn:cen.eu:en16931:2026#conformant#urn:aeat.es:spfe:1.0.0:extended");
    expect(out).toContain("<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>");
    expect(out).toContain('<cbc:CompanyID schemeID="FC">B12345674</cbc:CompanyID>');
    expect(out).toContain(
      "<cbc:StreetName>Calle Mayor 1, 2º</cbc:StreetName><cbc:CityName>Madrid</cbc:CityName><cbc:PostalZone>28013</cbc:PostalZone><cbc:CountrySubentity>Madrid</cbc:CountrySubentity>",
    );
    expect(out).toContain("<cbc:Name>urn:aeat:names:specification:schema:lin:REGI</cbc:Name>");
    expect(out).toContain("Salón Sol &amp; Luna SL");
    expect(out).not.toContain("UBLVersionID");
  });

  test("turns a credit note into a negative corrective invoice by differences", () => {
    const out = spfeInvoice(source("CreditNote", billing));
    expect(out).toContain("<cbc:InvoiceTypeCode>384</cbc:InvoiceTypeCode>");
    expect(out).toContain("<cbc:DocumentTypeCode>R1</cbc:DocumentTypeCode>");
    expect(out).toContain("<cbc:DocumentTypeCode>I</cbc:DocumentTypeCode>");
    expect(out).toContain('<cbc:InvoicedQuantity unitCode="C62">-2</cbc:InvoicedQuantity>');
    expect(out).toContain(
      '<cbc:TaxInclusiveAmount currencyID="EUR">-121.00</cbc:TaxInclusiveAmount>',
    );
    expect(out).toContain('<cbc:PriceAmount currencyID="EUR">100.00</cbc:PriceAmount>');
    expect(out).not.toContain("CreditNote");
  });

  test("uses 388 for an invoice replacing a simplified one", () => {
    expect(spfeInvoice(source("Invoice", billing))).toContain(
      "<cbc:InvoiceTypeCode>388</cbc:InvoiceTypeCode>",
    );
  });

  test("states IGIC as category L under the VAT scheme", () => {
    const out = spfeInvoice(source().replaceAll("<cbc:ID>VAT</cbc:ID>", "<cbc:ID>IGIC</cbc:ID>"));
    expect(out).toContain("<cbc:ID>L</cbc:ID><cbc:Percent>21.00</cbc:Percent>");
    expect(out).toContain("<cbc:ValueQualifier>IGIC</cbc:ValueQualifier>");
  });

  test.each<[string, string]>([
    [
      "a reference without its date",
      source("Invoice", billing.replace(/<cbc:IssueDate>.*?<\/cbc:IssueDate>/, "")),
    ],
    [
      "an unknown element",
      source().replace("<cbc:ID>B-7</cbc:ID>", "<cbc:ID>B-7</cbc:ID><cbc:Note>x</cbc:Note>"),
    ],
    ["an unstructured address", source().replaceAll(", 28013 Madrid", "")],
    [
      "totals that do not add up",
      source().replace(">121.00</cbc:TaxInclusiveAmount>", ">120.00</cbc:TaxInclusiveAmount>"),
    ],
    ["another currency", source().replaceAll('currencyID="EUR"', 'currencyID="USD"')],
    ["a DTD", source().replace("<Invoice", "<!DOCTYPE Invoice><Invoice")],
    ["a credit note without reference", source("CreditNote")],
  ])("rejects %s", (_, input) => {
    expect(() => spfeInvoice(input)).toThrow();
  });
});

describe("spfeStatus", () => {
  const base = {
    reference: "B12345674:2026-12-01:A:3",
    date: "2026-12-20",
    buyer: "12345678Z",
    id: "status-1",
    issuerName: "Salón SL",
  };

  test("states a payment with its due date", () => {
    const out = spfeStatus({ ...base, state: "paid", dueDate: "2026-12-31" });
    expect(out).toContain(
      "<cbc:ResponseCode>PAYMENT</cbc:ResponseCode><cbc:EffectiveDate>2026-12-20</cbc:EffectiveDate><cac:Status><cbc:ReferenceDate>2026-12-31</cbc:ReferenceDate><cac:Condition><cbc:AttributeID>DueDate</cbc:AttributeID>",
    );
    expect(out).toContain("<cbc:ID>A:3</cbc:ID><cbc:IssueDate>2026-12-01</cbc:IssueDate>");
  });

  test("states a rejection with its L1 code", () => {
    const out = spfeStatus({ ...base, state: "rejected", reason: "01" });
    expect(out).toContain("<cbc:ResponseCode>REJECTION</cbc:ResponseCode>");
    expect(out).toContain("<cbc:ConditionCode>01</cbc:ConditionCode>");
  });

  test("rejects free-text reasons, missing due dates and malformed references", () => {
    expect(() => spfeStatus({ ...base, state: "rejected", reason: "wrong price" })).toThrow();
    expect(() => spfeStatus({ ...base, state: "paid" })).toThrow();
    expect(() =>
      spfeStatus({ ...base, reference: "A-3", state: "rejected", reason: "01" }),
    ).toThrow();
    expect(() =>
      spfeStatus({ ...base, date: "2026-02-30", state: "rejected", reason: "01" }),
    ).toThrow();
  });
});
