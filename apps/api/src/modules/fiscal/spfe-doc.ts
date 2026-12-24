import { DomainError } from "../../errors";
/**
 * Documents for the AEAT public e-invoicing solution (SPFE): the UBL invoice of Anexo I and the
 * customer's payment or rejection ApplicationResponse of Anexo II. Anything that cannot be
 * stated exactly throws.
 */
import { localDateSchema, taxIdSchema } from "@sob/contracts";
import { DOMParser, type Element } from "@xmldom/xmldom";
import { formatAmount } from "./verifactu";

const UBL = "urn:oasis:names:specification:ubl:schema:xsd:";
const CBC = `${UBL}CommonBasicComponents-2`;
const CAC = `${UBL}CommonAggregateComponents-2`;
const AEAT = "urn:aeat:names:specification:schema:";
const PROVINCES =
  "Álava,Albacete,Alicante,Almería,Ávila,Badajoz,Illes Balears,Barcelona,Burgos,Cáceres,Cádiz,Castellón,Ciudad Real,Córdoba,A Coruña,Cuenca,Girona,Granada,Guadalajara,Gipuzkoa,Huelva,Huesca,Jaén,León,Lleida,La Rioja,Lugo,Madrid,Málaga,Murcia,Navarra,Ourense,Asturias,Palencia,Las Palmas,Pontevedra,Salamanca,Santa Cruz de Tenerife,Cantabria,Segovia,Sevilla,Soria,Tarragona,Teruel,Toledo,Valencia,Valladolid,Bizkaia,Zamora,Zaragoza,Ceuta,Melilla".split(
    ",",
  );

function fail(reason: string): never {
  throw new DomainError("invalid_state", `Unsupported SPFE document: ${reason}`);
}

function text(value: string) {
  const clean = value.trim();
  if (!clean || /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(clean))
    fail("empty or invalid text");
  return clean;
}

const date = (value: string) => localDateSchema.parse(value);
const xml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const tag = (name: string, value: string, attributes = "") =>
  `<cbc:${name}${attributes}>${xml(value)}</cbc:${name}>`;
const group = (name: string, ...content: string[]) =>
  `<cac:${name}>${content.join("")}</cac:${name}>`;

/** Reads an element child by child; `done` rejects whatever was not consumed. */
function read(element: Element) {
  const left: Element[] = [];
  for (const node of Array.from(element.childNodes)) {
    if (node.nodeType === 1) left.push(node as Element);
    else if (node.nodeType !== 3 || node.textContent?.trim()) fail("unexpected content");
  }
  const take = (uri: string, name: string) => {
    const index = left.findIndex((e) => e.namespaceURI === uri && e.localName === name);
    return index < 0 ? undefined : left.splice(index, 1)[0];
  };
  const value = (e: Element, attribute?: string) => {
    const names = Array.from(e.attributes, (a) => a.name);
    if (
      names.join() !== (attribute ?? "") ||
      Array.from(e.childNodes).some((n) => n.nodeType !== 3)
    )
      fail(`${e.localName} content`);
    return text(e.textContent ?? "");
  };
  const need = (uri: string, name: string) => take(uri, name) ?? fail(`missing ${name}`);
  return {
    basic: (name: string, attribute?: string) => value(need(CBC, name), attribute),
    optional(name: string) {
      const e = take(CBC, name);
      return e && value(e);
    },
    money(name: string) {
      const e = need(CBC, name);
      const amount = value(e, "currencyID");
      if (e.getAttribute("currencyID") !== "EUR" || !/^\d{1,12}\.\d{2}$/.test(amount))
        fail(`${name} must be a non-negative EUR amount`);
      return Number(amount.replace(".", ""));
    },
    quantity(name: string) {
      const e = need(CBC, name);
      const amount = value(e, "unitCode");
      if (e.getAttribute("unitCode") !== "C62" || !/^[1-9]\d{0,8}$/.test(amount)) fail(name);
      return Number(amount);
    },
    child: (name: string) => read(need(CAC, name)),
    maybe(name: string) {
      const e = take(CAC, name);
      return e && read(e);
    },
    all(name: string) {
      const found = [];
      for (let e = take(CAC, name); e; e = take(CAC, name)) found.push(read(e));
      return found.length ? found : fail(`missing ${name}`);
    },
    done() {
      if (left.length) fail(`unexpected ${left[0]!.localName}`);
    },
  };
}
type Reader = ReturnType<typeof read>;

/** Accepts `street, 28013 City`; the province follows from the postal code. */
function postalAddress(line: string) {
  const [, street, zip, city, rest] =
    /^(.+?),\s*(\d{5})\s+([^,]+?)\s*(?:,\s*([^,]+))?$/.exec(line) ??
    fail("address must be 'street, postal code city'");
  const province = PROVINCES[Number(zip!.slice(0, 2)) - 1];
  if (
    !province ||
    (rest && ![province, "España"].some((v) => v.toLowerCase() === rest.toLowerCase()))
  )
    fail("address province");
  return group(
    "PostalAddress",
    tag("StreetName", street!),
    tag("CityName", city!),
    tag("PostalZone", zip!),
    tag("CountrySubentity", province),
    group("Country", tag("IdentificationCode", "ES")),
  );
}

function party(source: Reader, role: "Supplier" | "Customer") {
  const wrapper = source.child(`Accounting${role}Party`);
  const p = wrapper.child("Party");
  const partyName = p.child("PartyName");
  partyName.basic("Name");
  const address = p.child("PostalAddress");
  const addressLine = address.child("AddressLine");
  const line = addressLine.basic("Line");
  const country = address.child("Country");
  if (country.basic("IdentificationCode") !== "ES") fail("only Spanish parties");
  const legal = p.child("PartyLegalEntity");
  const name = legal.basic("RegistrationName");
  const taxId = taxIdSchema.parse(legal.basic("CompanyID"));
  for (const r of [wrapper, p, partyName, address, addressLine, country, legal]) r.done();
  return {
    taxId,
    xml: group(
      `Accounting${role}Party`,
      group(
        "Party",
        postalAddress(line),
        group(
          "PartyTaxScheme",
          tag("CompanyID", taxId, ' schemeID="FC"'),
          group("TaxScheme", tag("ID", "LOC")),
        ),
        group("PartyLegalEntity", tag("RegistrationName", name), tag("CompanyID", taxId)),
      ),
    ),
  };
}

const REGIMES = {
  VAT: { code: "S", qualifier: "IVA" },
  IGIC: { code: "L", qualifier: "IGIC" },
  IPSI: { code: "M", qualifier: "IPSI" },
} as const;

/** Reads a tax category and restates it with the Anexo I codes (list L4). */
function category(source: Reader, name: string, withReason: boolean) {
  const c = source.child(name);
  const code = c.basic("ID");
  const percent = c.optional("Percent");
  const reason = c.optional("TaxExemptionReason");
  const scheme = c.child("TaxScheme");
  const id = scheme.basic("ID");
  c.done();
  scheme.done();
  const regime = id === "VAT" || id === "IGIC" || id === "IPSI" ? REGIMES[id] : fail("tax scheme");
  const rated = /^\d{1,3}\.\d{2}$/.test(percent ?? "") && Number(percent) > 0;
  if (
    !(code === "S" && rated && !reason) &&
    !(code === "E" && percent === "0.00" && (!withReason || /^E[1346]$/.test(reason ?? ""))) &&
    !(code === "O" && percent === undefined && (!withReason || reason === "N1"))
  )
    fail("tax category");
  const output = code === "S" ? regime.code : code;
  const why =
    !withReason || code === "S"
      ? ""
      : code === "E"
        ? `Operación exenta (${reason})`
        : "Operación no sujeta";
  return {
    key: `${id}:${code}:${percent ?? ""}`,
    qualifier: regime.qualifier,
    rate: code === "S" ? Number(percent) : 0,
    xml:
      tag("ID", output) +
      (percent === undefined ? "" : tag("Percent", percent)) +
      (why && tag("TaxExemptionReason", why)) +
      group("TaxScheme", tag("ID", "VAT")),
  };
}

export function spfeInvoice(ubl: string): string {
  if (ubl.length > 900_000 || ubl.includes("<!") || ubl.includes("\0")) fail("forbidden XML");
  const invalid = () => fail("invalid XML");
  const element =
    new DOMParser({ onError: invalid }).parseFromString(ubl, "application/xml").documentElement ??
    invalid();
  const kind = element.localName;
  if ((kind !== "Invoice" && kind !== "CreditNote") || element.namespaceURI !== `${UBL}${kind}-2`)
    fail("root element");
  const credit = kind === "CreditNote";
  const sign = credit ? -1 : 1;
  const money = (name: string, cents: number) =>
    tag(name, formatAmount(sign * cents), ' currencyID="EUR"');

  const root = read(element);
  if (root.basic("UBLVersionID") !== "2.1") fail("UBL version");
  const number = root.basic("ID");
  const issueDate = date(root.basic("IssueDate"));
  if (root.basic(`${kind}TypeCode`) !== (credit ? "381" : "380")) fail("document type");
  if (root.basic("DocumentCurrencyCode") !== "EUR") fail("currency");
  const billing = root.maybe("BillingReference");
  let previous = "";
  if (billing) {
    const reference = billing.child("InvoiceDocumentReference");
    previous = group(
      "BillingReference",
      group(
        "InvoiceDocumentReference",
        tag("ID", reference.basic("ID")),
        tag("IssueDate", date(reference.basic("IssueDate"))),
      ),
    );
    reference.done();
    billing.done();
  }
  if (credit && !previous) fail("a credit note needs the corrected invoice");
  // A full invoice that references an earlier one replaces a simplified invoice (388).
  const type = credit ? "384" : previous ? "388" : "380";

  const seller = party(root, "Supplier");
  const buyer = party(root, "Customer");
  if (seller.taxId === buyer.taxId) fail("seller and buyer are the same");

  const taxTotal = root.child("TaxTotal");
  const taxCents = taxTotal.money("TaxAmount");
  const breakdown = new Map<string, { base: number; tax: number }>();
  const subtotals = taxTotal.all("TaxSubtotal").map((s) => {
    const base = s.money("TaxableAmount");
    const tax = s.money("TaxAmount");
    const c = category(s, "TaxCategory", true);
    s.done();
    if (breakdown.has(c.key)) fail("repeated tax category");
    breakdown.set(c.key, { base, tax });
    return group(
      "TaxSubtotal",
      money("TaxableAmount", base),
      money("TaxAmount", tax),
      group("TaxCategory", c.xml),
    );
  });
  taxTotal.done();

  const totals = root.child("LegalMonetaryTotal");
  const net = totals.money("LineExtensionAmount");
  const exclusive = totals.money("TaxExclusiveAmount");
  const inclusive = totals.money("TaxInclusiveAmount");
  const prepaid = totals.money("PrepaidAmount");
  const payable = totals.money("PayableAmount");
  totals.done();
  const sum = (key: "base" | "tax") => [...breakdown.values()].reduce((n, b) => n + b[key], 0);
  if (
    net !== exclusive ||
    net !== sum("base") ||
    taxCents !== sum("tax") ||
    inclusive !== net + taxCents ||
    inclusive !== prepaid + payable
  )
    fail("totals do not add up");

  const bases = new Map<string, number>();
  const lines = root.all(`${kind}Line`).map((l) => {
    const id = l.basic("ID");
    const quantityTag = credit ? "CreditedQuantity" : "InvoicedQuantity";
    const quantity = l.quantity(quantityTag);
    const amount = l.money("LineExtensionAmount");
    const item = l.child("Item");
    const name = item.basic("Name");
    const c = category(item, "ClassifiedTaxCategory", false);
    const price = l.child("Price");
    const priceAmount = price.money("PriceAmount");
    const baseQuantity = price.quantity("BaseQuantity");
    for (const r of [l, item, price]) r.done();
    if (priceAmount !== amount || baseQuantity !== quantity) fail("line price");
    bases.set(c.key, (bases.get(c.key) ?? 0) + amount);
    return group(
      "InvoiceLine",
      tag("ID", id),
      tag("InvoicedQuantity", String(sign * quantity), ' unitCode="C62"'),
      money("LineExtensionAmount", amount),
      group(
        "Item",
        tag("Name", name),
        group("ClassifiedTaxCategory", c.xml),
        group(
          "AdditionalItemProperty",
          tag("Name", `${AEAT}lin:REGI`),
          tag("Value", "01"),
          tag("ValueQualifier", c.qualifier),
        ),
      ),
      // The unit price is never negative; a correction carries its sign in the quantity.
      group(
        "Price",
        tag("PriceAmount", formatAmount(priceAmount), ' currencyID="EUR"'),
        tag("BaseQuantity", String(baseQuantity), ' unitCode="C62"'),
      ),
    );
  });
  root.done();
  if (
    bases.size !== breakdown.size ||
    [...bases].some(([key, n]) => breakdown.get(key)?.base !== n)
  )
    fail("lines do not match the tax breakdown");

  const document = (id: string, code: string, description: string) =>
    group(
      "AdditionalDocumentReference",
      tag("ID", `${AEAT}${id}`),
      tag("DocumentTypeCode", code),
      tag("DocumentDescription", description),
    );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<Invoice xmlns="${UBL}Invoice-2" xmlns:cac="${CAC}" xmlns:cbc="${CBC}">`,
    tag("CustomizationID", "urn:cen.eu:en16931:2026#conformant#urn:aeat.es:spfe:1.0.0:extended"),
    tag("ProfileID", `${AEAT}profile:B2B`),
    tag("ID", number),
    tag("CopyIndicator", "false"),
    tag("IssueDate", issueDate),
    tag("InvoiceTypeCode", type),
    tag("DocumentCurrencyCode", "EUR", ' listID="ISO 4217 Alpha"'),
    previous,
    credit
      ? document("RECT:TIPO", "R1", "Factura rectificativa R1") +
        document("RECT:MODALIDAD", "I", "Rectificativa por diferencias")
      : "",
    seller.xml,
    buyer.xml,
    group("TaxTotal", money("TaxAmount", taxCents), ...subtotals),
    group(
      "LegalMonetaryTotal",
      money("LineExtensionAmount", net),
      money("TaxExclusiveAmount", exclusive),
      money("TaxInclusiveAmount", inclusive),
      money("PrepaidAmount", prepaid),
      money("PayableAmount", payable),
    ),
    ...lines,
    "</Invoice>",
  ].join("");
}

export function spfeStatus(input: {
  /** `sellerTaxId:YYYY-MM-DD:number` of the invoice. */
  reference: string;
  state: "paid" | "rejected";
  /** Date of the payment or rejection. */
  date: string;
  /** Rejections only, list L1: 01 commercial, 02 private consumption or unrelated to business. */
  reason?: string;
  buyer: string;
  id: string;
  /** Seller's registered name, mandatory in Anexo II. */
  issuerName: string;
  /** Payment due date, mandatory in Anexo II for payments. */
  dueDate?: string;
}): string {
  const [, sellerId, issued, number] =
    /^([^:]+):(\d{4}-\d{2}-\d{2}):(.+)$/.exec(input.reference) ?? fail("invoice reference");
  const seller = taxIdSchema.parse(sellerId);
  if (seller === taxIdSchema.parse(input.buyer)) fail("seller and buyer are the same");
  const effective = date(input.date);
  const paid = input.state === "paid";
  if (!paid && input.state !== "rejected") fail("state");
  if (paid ? input.reason !== undefined : input.reason !== "01" && input.reason !== "02")
    fail("rejection reason must be 01 or 02, and payments carry none");
  if (paid !== (input.dueDate !== undefined)) fail("a due date is required for payments only");
  const status = paid
    ? tag("ReferenceDate", date(input.dueDate!)) + group("Condition", tag("AttributeID", "DueDate"))
    : tag("ConditionCode", input.reason!);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<ApplicationResponse xmlns="${UBL}ApplicationResponse-2" xmlns:cac="${CAC}" xmlns:cbc="${CBC}">`,
    tag("ID", text(input.id)),
    tag("IssueDate", effective),
    // Empty as in the AEAT samples: the ebMS header identifies both parties.
    "<cac:SenderParty/><cac:ReceiverParty/>",
    group(
      "DocumentResponse",
      group(
        "Response",
        tag("ResponseCode", paid ? "PAYMENT" : "REJECTION"),
        tag("EffectiveDate", effective),
        group("Status", status),
      ),
      group(
        "DocumentReference",
        tag("ID", text(number!)),
        tag("IssueDate", date(issued!)),
        tag("DocumentType", "Invoice"),
        group(
          "IssuerParty",
          group("PartyTaxScheme", tag("CompanyID", seller), "<cac:TaxScheme/>"),
          group("PartyLegalEntity", tag("RegistrationName", text(input.issuerName))),
        ),
      ),
    ),
    "</ApplicationResponse>",
  ].join("");
}

export function supplierDocument(input: {
  code: "SETTLEMENT" | "DEFAULT" | "CANCELINVOICE";
  number: string;
  issued: string;
  seller: string;
  name: string;
  today: string;
  effective: string;
  due?: string;
  reason?: string;
}) {
  const extra =
    input.code === "SETTLEMENT"
      ? group(
          "Status",
          tag("ReferenceDate", date(input.due!)),
          group("Condition", tag("AttributeID", "DueDate")),
        )
      : "";
  return [
    `<ApplicationResponse xmlns="${UBL}ApplicationResponse-2" xmlns:cac="${CAC}" xmlns:cbc="${CBC}">`,
    tag("ID", crypto.randomUUID()),
    tag("IssueDate", date(input.today)),
    "<cac:SenderParty/><cac:ReceiverParty/>",
    group(
      "DocumentResponse",
      group(
        "Response",
        tag("ResponseCode", input.code),
        input.code === "CANCELINVOICE" ? tag("Description", text(input.reason!)) : "",
        tag("EffectiveDate", date(input.effective)),
        extra,
      ),
      group(
        "DocumentReference",
        tag("ID", text(input.number)),
        tag("IssueDate", date(input.issued)),
        tag("DocumentType", "Invoice"),
        group(
          "IssuerParty",
          group(
            "PartyTaxScheme",
            tag("CompanyID", taxIdSchema.parse(input.seller)),
            "<cac:TaxScheme/>",
          ),
          group("PartyLegalEntity", tag("RegistrationName", text(input.name))),
        ),
      ),
    ),
    "</ApplicationResponse>",
  ].join("");
}
