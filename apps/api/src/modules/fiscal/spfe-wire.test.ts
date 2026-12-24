import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { buildSpfeRequest, parseSpfeResponse, SpfeFaultError, spfeCall } from "./spfe-wire";

const ids = {
  messageId: "uuid-invoices-123",
  conversationId: "c73b7fdc-1ab0-4b1e-b295-ac9e4a35d764",
  timestamp: "2026-05-28T09:00:00.000Z",
};
const expected = { action: "SUBMITINVOICE" as const, ...ids };
const invoice = `<?xml version="1.0" encoding="UTF-8"?><Invoice>Peluquería</Invoice>`;

// Header of the AEAT example "Respuesta_ebXML- SUBMITINVOICE.xml".
const envelope = (
  partProperties = "",
) => `<soapenv:Envelope xmlns:soapenv="http://www.w3.org/2003/05/soap-envelope">
<soapenv:Header><ns2:Messaging xmlns:ns2="http://docs.oasis-open.org/ebxml-msg/ebms/v3.0/ns/core/200704/">
<ns2:UserMessage><ns2:MessageInfo><ns2:Timestamp>2026-10-05T09:33:09.255Z</ns2:Timestamp>
<ns2:MessageId>uuid-response-123</ns2:MessageId><ns2:RefToMessageId>uuid-invoices-123</ns2:RefToMessageId></ns2:MessageInfo>
<ns2:CollaborationInfo><ns2:Service>urn:cen.eu:en16931:submitinvoice</ns2:Service><ns2:Action>SUBMITINVOICE</ns2:Action>
<ns2:ConversationId>c73b7fdc-1ab0-4b1e-b295-ac9e4a35d764</ns2:ConversationId></ns2:CollaborationInfo>
<ns2:PayloadInfo><ns2:PartInfo href="cid:RespuestaAltaFacturas.xml"><ns2:PartProperties>
<ns2:Property name="MimeType">application/xml</ns2:Property>${partProperties}</ns2:PartProperties></ns2:PartInfo></ns2:PayloadInfo>
</ns2:UserMessage></ns2:Messaging></soapenv:Header><soapenv:Body/></soapenv:Envelope>`;

const business = `<DocumentStatus>Aceptación</DocumentStatus>`;
const multipartHeaders = {
  "content-type": `multipart/related; type="application/soap+xml"; boundary="b1"; start="<root>"`,
};
const multipart = (attachment: Buffer, head = envelope(), extra = "") =>
  Buffer.concat([
    Buffer.from(`--b1\r\nContent-ID: <root>\r\n\r\n${head}\r\n`),
    Buffer.from(`--b1\r\n${extra}Content-ID: <RespuestaAltaFacturas.xml>\r\n\r\n`),
    attachment,
    Buffer.from("\r\n--b1--\r\n"),
  ]);
const parse = (body: Buffer, headers: Record<string, string> = multipartHeaders, status = 200) =>
  parseSpfeResponse(status, headers, body, expected);

describe("buildSpfeRequest", () => {
  test("submits the invoice as an attachment of an ebMS message", () => {
    const request = buildSpfeRequest("SUBMITINVOICE", "89890001K", invoice, ids);
    const body = request.body.toString();
    expect(request.path).toBe("/wlpl/SPFE-FACT/ws/SendInvoiceSOAP");
    expect(request.headers["Content-Type"]).toContain(
      `action="https://www.agenciatributaria.gob.es/spfe/ns/services/SendInvoice/v1/SendInvoice"`,
    );
    expect(body).toContain("<eb:Service>urn:cen.eu:en16931:submitinvoice</eb:Service>");
    expect(body).toContain(">89890001K</eb:PartyId>");
    expect(body).toContain(">Q2826000H</eb:PartyId>");
    expect(body).toContain(`<eb:PartInfo href="cid:payload.xml">`);
    expect(body).toContain(`Content-ID: <payload.xml>\r\n\r\n${invoice}\r\n`);
  });

  test("sends the role of queries and downloads", () => {
    const role = (action: string) =>
      /name="Role">(\w+)</.exec(
        buildSpfeRequest(action, "89890001K", invoice).body.toString(),
      )?.[1];
    expect(role("QUERYBYID")).toBe("AccountingSupplierParty");
    expect(role("DOWNLOADBYLOC:AccountingCustomerParty")).toBe("AccountingCustomerParty");
  });

  test("puts the filter in the header without attachment", () => {
    const filter = `<eb:MessageProperties><!-- x --><eb:Property name="Role">AccountingSupplierParty</eb:Property>
<eb:Property name="InvoiceRegistrationName">Uñas &amp; Co</eb:Property></eb:MessageProperties>`;
    const body = buildSpfeRequest("QUERYBYFILTER", "89890001K", filter).body.toString();
    expect(body).toContain(`name="InvoiceRegistrationName">Uñas &amp; Co</eb:Property>`);
    expect(body).not.toContain("PayloadInfo");
    expect(body).not.toContain("payload.xml");
  });

  test("validates an invoice inside the SOAP body", () => {
    const request = buildSpfeRequest("VALIDATEINVOICE", "89890001K", invoice);
    expect(request.headers["Content-Type"]).toStartWith("application/soap+xml");
    expect(request.body.toString()).toContain("<soap:Body><Invoice>");
  });

  test("rejects what is not in the catalogue", async () => {
    for (const action of ["submit", "toString", "SUBMITINVOICE:AccountingSupplierParty"])
      expect(() => buildSpfeRequest(action, "89890001K", invoice)).toThrow("Unknown SPFE action");
    expect(() => buildSpfeRequest("SUBMITINVOICE", "<x>", invoice)).toThrow("NIF");
    await expect(
      spfeCall({ cert: "", key: "", nif: "89890001K" }, "nope", invoice),
    ).rejects.toThrow("Unknown SPFE action");
  });
});

describe("parseSpfeResponse", () => {
  test("returns the attached documents", () => {
    expect(parse(multipart(Buffer.from(business)))).toEqual([business]);
  });

  test("decompresses gzip bodies and attachments", () => {
    const gzip = gzipSync(business);
    const flagged = envelope(
      `<ns2:Property name="CompressionType">application/gzip</ns2:Property>`,
    );
    expect(parse(multipart(gzip, flagged))).toEqual([business]);
    expect(parse(multipart(gzip, envelope(), "Content-Type: application/gzip\r\n"))).toEqual([
      business,
    ]);
    expect(
      parse(gzipSync(multipart(Buffer.from(business))), {
        ...multipartHeaders,
        "content-encoding": "gzip",
      }),
    ).toEqual([business]);
  });

  test("refuses a response to another message", () => {
    const body = multipart(Buffer.from(business), envelope().replace("uuid-invoices-123", "other"));
    expect(() => parse(body)).toThrow("RefToMessageId");
    expect(() => parse(Buffer.from(envelope()), {})).toThrow("missing attachment");
  });

  test("correlates by conversation when the reference is absent, as in the cancel example", () => {
    const head = envelope().replace(/<ns2:RefToMessageId>.*?<\/ns2:RefToMessageId>/, "");
    expect(parse(multipart(Buffer.from(business), head))).toEqual([business]);
    const other = head.replace(ids.conversationId, "other");
    expect(() => parse(multipart(Buffer.from(business), other))).toThrow("ConversationId");
  });

  test("raises SOAP faults", () => {
    const fault = (code: string) =>
      Buffer.from(
        `<env:Envelope xmlns:env="http://www.w3.org/2003/05/soap-envelope"><env:Body><env:Fault><env:Code><env:Value>env:${code}</env:Value></env:Code><env:Reason><env:Text xml:lang="es">Error &amp; fin</env:Text></env:Reason></env:Fault></env:Body></env:Envelope>`,
      );
    const caught = (code: string) => {
      try {
        parse(fault(code), { "content-type": "application/soap+xml" }, 500);
      } catch (error) {
        return error as SpfeFaultError;
      }
    };
    expect(caught("Sender")).toMatchObject({ reason: "Error & fin", retryable: false });
    expect(caught("Receiver")?.retryable).toBe(true);
    expect(() => parse(Buffer.from("<html/>"), {}, 403)).toThrow("HTTP 403");
  });

  test("returns the inline validation result with its namespaces", () => {
    const body = `<env:Envelope xmlns:env="http://www.w3.org/2003/05/soap-envelope" xmlns:cbc="urn:cbc"><env:Header/><env:Body Id="Body"><DocumentStatus xmlns="urn:ds"><cbc:ID>1</cbc:ID></DocumentStatus></env:Body></env:Envelope>`;
    const [document] = parseSpfeResponse(200, {}, Buffer.from(body), {
      ...ids,
      action: "VALIDATEINVOICE",
    });
    expect(document).toStartWith("<DocumentStatus ");
    expect(document).toContain(`xmlns:cbc="urn:cbc"`);
  });
});
