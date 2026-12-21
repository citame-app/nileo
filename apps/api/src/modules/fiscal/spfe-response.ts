import { DOMParser, type Element } from "@xmldom/xmldom";
import { DomainError } from "../../errors";
import { fiscalDate, xml } from "./verifactu";

const ns = "urn:oasis:names:specification:ubl:schema:xsd:";
const cac = ns + "CommonAggregateComponents-2",
  cbc = ns + "CommonBasicComponents-2";
const soap = "http://www.w3.org/2003/05/soap-envelope";
function fail(): never {
  throw new DomainError("invalid_state", "Invalid or unrelated AEAT SPFE response");
}
function children(e: Element, name: string, uri: string) {
  const found = Array.from(e.childNodes).filter(
    (n): n is Element =>
      n.nodeType === 1 && (n as Element).localName === name && (n as Element).namespaceURI === uri,
  );
  return found;
}
function child(e: Element, name: string, uri = cbc) {
  const found = children(e, name, uri);
  if (found.length !== 1) fail();
  return found[0]!;
}
function field(e: Element, name: string) {
  const node = child(e, name);
  if (node.childNodes.length !== 1 || node.firstChild?.nodeType !== 3) fail();
  const value = node.textContent?.trim();
  return value || fail();
}
export function spfeResult(source: string, reference: string) {
  if (source.length > 2000000 || /<!DOCTYPE|<!ENTITY/i.test(source)) fail();
  let root = new DOMParser({ onError: fail }).parseFromString(
    source,
    "application/xml",
  ).documentElement!;
  if (root.namespaceURI === soap && root.localName === "Envelope")
    root = child(child(root, "Body", soap), "DocumentStatus", ns + "DocumentStatus-2");
  if (root.namespaceURI !== ns + "DocumentStatus-2" || root.localName !== "DocumentStatus") fail();
  const result = child(root, "DocumentResponse", cac);
  const details = children(result, "DocumentReference", cac).map((doc) => {
    const seller = field(child(child(doc, "IssuerParty", cac), "PartyTaxScheme", cac), "CompanyID");
    if ([seller, field(doc, "IssueDate"), field(doc, "ID")].join(":") !== reference) fail();
    return {
      code: field(doc, "DocumentStatusCode"),
      description: field(doc, "DocumentDescription"),
    };
  });
  if (!details.length) fail();
  const global = field(child(result, "Response", cac), "ResponseCode");
  return {
    id: field(root, "ID"),
    accepted: global === "200" && details.length === 1 && details[0]!.code === "200",
    global,
    details,
  };
}
export function downloadRequest(
  input: { seller: string; number: string; date: string; name: string },
  at: Date,
) {
  return `<ApplicationResponse xmlns="${ns}ApplicationResponse-2" xmlns:cac="${cac}" xmlns:cbc="${cbc}"><cbc:ID>${crypto.randomUUID()}</cbc:ID><cbc:IssueDate>${fiscalDate(at)}</cbc:IssueDate><cac:SenderParty/><cac:ReceiverParty/><cac:DocumentResponse><cac:Response><cbc:ResponseCode>DOWNLOADBYID</cbc:ResponseCode><cbc:Description>Solicitud de descarga</cbc:Description></cac:Response><cac:DocumentReference><cbc:ID>${xml(input.number)}</cbc:ID><cbc:IssueDate>${xml(input.date)}</cbc:IssueDate><cbc:DocumentType>Invoice</cbc:DocumentType><cac:IssuerParty><cac:PartyTaxScheme><cbc:CompanyID>${xml(input.seller)}</cbc:CompanyID><cac:TaxScheme/></cac:PartyTaxScheme><cac:PartyLegalEntity><cbc:RegistrationName>${xml(input.name)}</cbc:RegistrationName></cac:PartyLegalEntity></cac:IssuerParty></cac:DocumentReference></cac:DocumentResponse></ApplicationResponse>`;
}
export function paymentTerms(source: string, paid: boolean) {
  const root = new DOMParser({ onError: fail }).parseFromString(
    source,
    "application/xml",
  ).documentElement!;
  const party = child(child(root, "AccountingSupplierParty", cac), "Party", cac);
  return {
    issuerName: field(child(party, "PartyLegalEntity", cac), "RegistrationName"),
    ...(paid ? { dueDate: field(root, "DueDate") } : {}),
  };
}

export function registered(source: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) fail();
  const root = new DOMParser({ onError: fail }).parseFromString(
    source,
    "application/xml",
  ).documentElement!;
  if (root.namespaceURI !== ns + "DocumentStatus-2" || root.localName !== "DocumentStatus") fail();
  const status = child(child(child(root, "DocumentResponse", cac), "Response", cac), "Status", cac);
  if (field(status, "StatusReasonCode") !== "200") fail();
  return {
    sequence: children(status, "SequenceID", cbc).length ? field(status, "SequenceID") : null,
    invoices: children(root, "AdditionalDocumentResponse", cac).map((row) => {
      const doc = child(row, "DocumentReference", cac);
      return {
        seller: field(child(child(doc, "IssuerParty", cac), "PartyTaxScheme", cac), "CompanyID"),
        date: field(doc, "IssueDate"),
        number: field(doc, "ID"),
        state: field(child(row, "Response", cac), "ResponseCode"),
      };
    }),
  };
}
