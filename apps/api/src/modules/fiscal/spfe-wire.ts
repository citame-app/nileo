import { fiscalPlatform } from "./context";
import { readCappedBytes } from "../../outbound";
import { credentials as loadCredentials } from "./vault";
import { randomUUID } from "node:crypto";

import { request } from "node:https";
import { gunzipSync } from "node:zlib";

/**
 * Wire layer of the AEAT SPFE web services (Catálogo de Servicios 0.1.7 and its PRE WSDLs):
 * SOAP 1.2 carrying ebMS 3.0 headers, with the UBL document as a multipart/related attachment.
 * Preproduction only: there are no published production addresses.
 */
const HOST = "prewww1.aeat.es";
const PATH = "/wlpl/SPFE-FACT/ws/";
const SOAP_ACTION = "https://www.agenciatributaria.gob.es/spfe/ns/services/";
const AEAT_NIF = "Q2826000H";
const PARTY_TYPE = "urn:oasis:names:tc:ebcore:partyid-type:iso6523:9920";
const NS_SOAP = "http://www.w3.org/2003/05/soap-envelope";
const NS_EB = "http://docs.oasis-open.org/ebxml-msg/ebms/v3.0/ns/core/200704/";
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

/** `service: null` is the validation service, which is plain SOAP without ebMS. */
const OPERATIONS = {
  SUBMITINVOICE: { name: "SendInvoice", service: "submitinvoice", role: false },
  CANCELINVOICE: { name: "CancelInvoice", service: "cancelinvoice", role: false },
  QUERYBYID: { name: "GetInvoices", service: "queryinvoice", role: true },
  QUERYBYFILTER: { name: "GetRegisteredInvoice", service: "queryinvoices", role: true },
  DOWNLOADBYID: { name: "DownloadInvoicesByID", service: "downloadinvoice", role: true },
  DOWNLOADBYLOC: { name: "DownloadInvoicesByLOC", service: "downloadinvoice", role: true },
  ACCOUNTINGCUSTOMERPARTYACTION: {
    name: "CustomerInvoiceEvents",
    service: "submitaction",
    role: false,
  },
  ACCOUNTINGSUPPLIERPARTYACTION: {
    name: "SupplierInvoiceEvents",
    service: "submitaction",
    role: false,
  },
  VALIDATEINVOICE: { name: "ValidationInvoice", service: null, role: false },
} as const;

export type SpfeAction = keyof typeof OPERATIONS;
export const SPFE_ACTIONS = Object.keys(OPERATIONS) as SpfeAction[];

const ROLES = ["AccountingSupplierParty", "AccountingCustomerParty"];

/** A SOAP 1.2 fault or ebMS error. `retryable` is the catalogue's "resend" case (env:Receiver). */
export class SpfeFaultError extends Error {
  override name = "SpfeFaultError";
  constructor(
    readonly code: string,
    readonly reason: string,
    readonly retryable: boolean,
    readonly status: number,
  ) {
    super(`SPFE ${code}: ${reason}`);
  }
}

const escapeXml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const unescapeXml = (value: string) =>
  value.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g, (_, entity: string) => {
    if (entity[0] === "#")
      return String.fromCodePoint(
        entity[1] === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)),
      );
    return { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }[entity]!;
  });

const stripProlog = (document: string) =>
  document
    .replace(/^\uFEFF/, "")
    .replace(/^\s*<\?xml[^>]*\?>/, "")
    .trim();

interface Element {
  attributes: string;
  inner: string;
}

/** Elements by local name, whatever their prefix. Only for names that never nest in themselves. */
function elements(source: string, name: string): Element[] {
  const tag = new RegExp(
    `<((?:[\\w.-]+:)?${name})(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</\\1\\s*>)`,
    "g",
  );
  return [...source.matchAll(tag)].map((m) => ({ attributes: m[2]!, inner: m[3] ?? "" }));
}

const first = (source: string, name: string) => elements(source, name)[0];
const textOf = (source: string, name: string) =>
  unescapeXml(first(source, name)?.inner ?? "").trim();

function attribute(attributes: string, name: string) {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  return match ? unescapeXml(match[1] ?? match[2] ?? "") : undefined;
}

const properties = (source: string) =>
  new Map(
    elements(source, "Property").map((p) => [
      attribute(p.attributes, "name") ?? "",
      unescapeXml(p.inner).trim(),
    ]),
  );

export interface SpfeExpectation {
  action: SpfeAction;
  messageId: string;
  conversationId: string;
}

export interface SpfeRequest extends SpfeExpectation {
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}

/**
 * `action` is one of SPFE_ACTIONS. Those that need a role (queries and downloads) take it as a
 * suffix, `QUERYBYID:AccountingCustomerParty`, and default to AccountingSupplierParty.
 * QUERYBYFILTER has no attachment: its payload is the `<MessageProperties>` document, Role included.
 */
export function buildSpfeRequest(
  action: string,
  nif: string,
  payload: string,
  ids: { messageId: string; conversationId: string; timestamp: string } = {
    messageId: randomUUID(),
    conversationId: randomUUID(),
    timestamp: new Date().toISOString(),
  },
): SpfeRequest {
  const [key = "", suffix, ...rest] = action.split(":");
  if (!Object.hasOwn(OPERATIONS, key)) throw new Error(`Unknown SPFE action: ${action}`);
  const code = key as SpfeAction;
  const operation = OPERATIONS[code];
  const suffixAllowed = operation.role && code !== "QUERYBYFILTER";
  if (rest.length || (suffix !== undefined && (!suffixAllowed || !ROLES.includes(suffix))))
    throw new Error(`Unknown SPFE action: ${action}`);
  if (!/^[0-9A-Z]{9}$/.test(nif)) throw new Error("Invalid certificate NIF");
  if (/<!DOCTYPE/i.test(payload)) throw new Error("SPFE payload must not declare a DOCTYPE");
  const document = payload.replace(/^\uFEFF/, "").trim();
  if (!document.startsWith("<")) throw new Error("SPFE payload is not an XML document");

  const path = `${PATH}${operation.name}SOAP`;
  const soapAction = `${SOAP_ACTION}${operation.name}/v1/${operation.name}`;
  const expectation = {
    action: code,
    messageId: ids.messageId,
    conversationId: ids.conversationId,
  };
  const soapType = `application/soap+xml; charset=UTF-8; action="${soapAction}"`;

  if (operation.service === null) {
    const envelope = `<?xml version="1.0" encoding="UTF-8"?><soap:Envelope xmlns:soap="${NS_SOAP}"><soap:Header/><soap:Body>${stripProlog(document)}</soap:Body></soap:Envelope>`;
    return {
      ...expectation,
      path,
      headers: { "Content-Type": soapType },
      body: Buffer.from(envelope),
    };
  }

  let messageProperties: Array<[string, string]> = [];
  let attached = true;
  if (code === "QUERYBYFILTER") {
    const source = document.replace(/<!--[\s\S]*?-->/g, "");
    messageProperties = [...properties(source)];
    if (
      !first(source, "MessageProperties") ||
      !ROLES.includes(properties(source).get("Role") ?? "")
    )
      throw new Error("QUERYBYFILTER needs a MessageProperties document with a Role");
    attached = false;
  } else if (operation.role) messageProperties = [["Role", suffix ?? ROLES[0]!]];

  const party = (tag: string, id: string, role: string) =>
    `<eb:${tag}><eb:PartyId type="${PARTY_TYPE}">${id}</eb:PartyId><eb:Role>ebms:${role}</eb:Role></eb:${tag}>`;
  const envelope = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<soap:Envelope xmlns:soap="${NS_SOAP}" xmlns:eb="${NS_EB}">`,
    `<soap:Header><eb:Messaging><eb:UserMessage>`,
    `<eb:MessageInfo><eb:Timestamp>${ids.timestamp}</eb:Timestamp><eb:MessageId>${ids.messageId}</eb:MessageId></eb:MessageInfo>`,
    `<eb:PartyInfo>${party("From", nif, "initiator")}${party("To", AEAT_NIF, "responder")}</eb:PartyInfo>`,
    `<eb:CollaborationInfo><eb:Service>urn:cen.eu:en16931:${operation.service}</eb:Service><eb:Action>${code}</eb:Action><eb:ConversationId>${ids.conversationId}</eb:ConversationId></eb:CollaborationInfo>`,
    messageProperties.length
      ? `<eb:MessageProperties>${messageProperties
          .map(([n, v]) => `<eb:Property name="${escapeXml(n)}">${escapeXml(v)}</eb:Property>`)
          .join("")}</eb:MessageProperties>`
      : "",
    attached
      ? `<eb:PayloadInfo><eb:PartInfo href="cid:payload.xml"><eb:PartProperties><eb:Property name="MimeType">application/xml</eb:Property></eb:PartProperties></eb:PartInfo></eb:PayloadInfo>`
      : "",
    `</eb:UserMessage></eb:Messaging></soap:Header><soap:Body/></soap:Envelope>`,
  ].join("");

  const boundary = `spfe-${randomUUID()}`;
  const part = (type: string, contentId: string, content: string) =>
    `--${boundary}\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: binary\r\nContent-ID: <${contentId}>\r\n\r\n${content}\r\n`;
  const body = [
    part(soapType, "envelope.xml", envelope),
    attached ? part("application/xml; charset=UTF-8", "payload.xml", document) : "",
    `--${boundary}--\r\n`,
  ].join("");
  return {
    ...expectation,
    path,
    headers: {
      "Content-Type": `multipart/related; type="application/soap+xml"; start="<envelope.xml>"; boundary="${boundary}"; action="${soapAction}"`,
    },
    body: Buffer.from(body),
  };
}

type Headers = Record<string, string | string[] | undefined>;

interface Part {
  headers: Record<string, string>;
  body: Buffer;
}

const header = (headers: Headers, name: string) => String(headers[name] ?? "");
const parameter = (value: string, name: string) => {
  const match = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i").exec(value);
  return match?.[1] ?? match?.[2];
};
const gunzip = (data: Buffer) => gunzipSync(data, { maxOutputLength: MAX_RESPONSE_BYTES });

function decodeTransfer(body: Buffer, encoding: string) {
  if (encoding === "base64") return Buffer.from(body.toString("latin1"), "base64");
  if (encoding === "quoted-printable")
    return Buffer.from(
      body
        .toString("latin1")
        .replace(/=\r?\n/g, "")
        .replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
      "latin1",
    );
  return body;
}

function mimeParts(body: Buffer, boundary: string): Part[] {
  // A delimiter is CRLF + "--" + boundary; the CRLF before the first one may be missing.
  const data = Buffer.concat([Buffer.from("\r\n"), body]);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const parts: Part[] = [];
  let at = data.indexOf(delimiter);
  while (at >= 0) {
    const after = at + delimiter.length;
    if (data.toString("latin1", after, after + 2) === "--") return parts;
    const next = data.indexOf(delimiter, after);
    const split = data.indexOf("\r\n\r\n", after);
    if (next < 0 || split < 0 || split > next) break;
    const headers: Record<string, string> = {};
    for (const line of data.toString("utf8", after, split).split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon > 0) headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
    }
    const encoding = (headers["content-transfer-encoding"] ?? "").toLowerCase();
    parts.push({ headers, body: decodeTransfer(data.subarray(split + 4, next), encoding) });
    at = next;
  }
  throw new Error("SPFE response has a truncated MIME body");
}

const decodeUtf8 = (data: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(data);
const contentId = (value: string) => value.trim().replace(/^<|>$/g, "");

/** The validation answer sits inline in the body; keep the namespaces declared around it. */
function inlineDocument(envelope: string) {
  const body = first(envelope, "Body")?.inner.trim();
  const root = body && /^<[\w.:-]+/.exec(body)?.[0];
  if (!body || !root) throw new Error("SPFE response has an empty SOAP body");
  const own = body.slice(0, body.indexOf(">"));
  const inherited = new Map<string, string>();
  for (const tag of envelope.matchAll(/<(?:[\w.-]+:)?(?:Envelope|Body)(?=[\s>])[^>]*>/g))
    for (const ns of tag[0].matchAll(/(xmlns(?::[\w.-]+)?)\s*=\s*(?:"[^"]*"|'[^']*')/g))
      inherited.set(ns[1]!, ns[0]);
  const missing = [...inherited]
    .filter(([name]) => !new RegExp(`\\s${name}\\s*=`).test(own))
    .map(([, declaration]) => ` ${declaration}`)
    .join("");
  return `${root}${missing}${body.slice(root.length)}`;
}

/** Returns the decoded business documents, in the order the ebMS header lists them. */
export function parseSpfeResponse(
  status: number,
  headers: Headers,
  raw: Buffer,
  expected: SpfeExpectation,
): string[] {
  const invalid = (why: string) => new Error(`SPFE response (HTTP ${status}): ${why}`);
  const body = /gzip/i.test(header(headers, "content-encoding")) ? gunzip(raw) : raw;
  const type = header(headers, "content-type");
  let parts: Part[] = [];
  let root = body;
  if (/^\s*multipart\/related/i.test(type)) {
    const boundary = parameter(type, "boundary");
    if (!boundary) throw invalid("multipart without boundary");
    parts = mimeParts(body, boundary);
    const start = parameter(type, "start");
    const envelopePart = start
      ? parts.find((p) => contentId(p.headers["content-id"] ?? "") === contentId(start))
      : parts[0];
    if (!envelopePart) throw invalid("missing SOAP part");
    root = envelopePart.body;
  }
  const envelope = decodeUtf8(root).replace(/<!--[\s\S]*?-->/g, "");
  if (!first(envelope, "Envelope")) throw invalid("not a SOAP envelope");

  const fault = first(first(envelope, "Body")?.inner ?? "", "Fault");
  if (fault) {
    const code = textOf(first(fault.inner, "Code")?.inner ?? "", "Value");
    throw new SpfeFaultError(
      code,
      textOf(fault.inner, "Text"),
      /(^|:)Receiver$/.test(code),
      status,
    );
  }
  const signal = first(envelope, "SignalMessage");
  const error = signal && first(signal.inner, "Error");
  if (error)
    throw new SpfeFaultError(
      attribute(error.attributes, "errorCode") ?? "ebMS",
      textOf(error.inner, "Description") || (attribute(error.attributes, "shortDescription") ?? ""),
      false,
      status,
    );
  if (status < 200 || status >= 300) throw invalid("request rejected without a SOAP fault");
  if (expected.action === "VALIDATEINVOICE") return [inlineDocument(envelope)];

  const message = first(envelope, "UserMessage")?.inner;
  if (!message) throw invalid("no ebMS UserMessage");
  // The AEAT cancel and event examples omit RefToMessageId; ConversationId is unique per call.
  const reference = textOf(message, "RefToMessageId");
  if (reference && reference !== expected.messageId)
    throw invalid("RefToMessageId does not match the request");
  if (textOf(message, "ConversationId") !== expected.conversationId)
    throw invalid("ConversationId does not match the request");
  if (textOf(message, "Action") !== expected.action)
    throw invalid("Action does not match the request");

  return elements(first(message, "PayloadInfo")?.inner ?? "", "PartInfo").map((info) => {
    const href = attribute(info.attributes, "href") ?? "";
    if (!href.startsWith("cid:")) throw invalid("PartInfo without a cid reference");
    const id = decodeURIComponent(href.slice(4));
    const part = parts.find((p) => contentId(p.headers["content-id"] ?? "") === id);
    if (!part) throw invalid(`missing attachment ${id}`);
    const compressed =
      /gzip/i.test(part.headers["content-type"] ?? "") ||
      /gzip/i.test(part.headers["content-encoding"] ?? "") ||
      /gzip/i.test(properties(info.inner).get("CompressionType") ?? "");
    return decodeUtf8(compressed ? gunzip(part.body) : part.body).replace(/^\uFEFF/, "");
  });
}

/**
 * Sends one operation with the holder's certificate (PEM file paths; `nif` is the certificate's)
 * and returns the response documents. Seal certificates use another host and are not supported.
 */
export async function spfeCall(
  config: { cert: string; key: string; nif: string; seal?: boolean },
  action: string,
  payload: string,
): Promise<string[]> {
  const message = buildSpfeRequest(action, config.nif, payload);
  const platform = fiscalPlatform.getStore();
  if (platform) {
    if (!platform.spfe) throw Error("Missing SPFE mTLS binding");
    const host = config.seal ? "prewww10.aeat.es" : HOST;
    const response = await platform.spfe("https://" + host + message.path, {
      method: "POST",
      headers: message.headers,
      body: new Uint8Array(message.body),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await readCappedBytes(response, MAX_RESPONSE_BYTES);
    if (!data) throw Error("SPFE response too large");
    return parseSpfeResponse(
      response.status,
      { "content-type": response.headers.get("content-type") ?? "" },
      data,
      message,
    );
  }
  const { cert, key } = await loadCredentials(config);
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: config.seal ? "prewww10.aeat.es" : HOST,
        path: message.path,
        method: "POST",
        cert,
        key,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          ...message.headers,
          "Accept-Encoding": "gzip",
          "Content-Length": String(message.body.length),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) outgoing.destroy(new Error("SPFE response too large"));
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          if (!response.complete) return reject(new Error("SPFE response was cut off"));
          try {
            resolve(
              parseSpfeResponse(
                response.statusCode ?? 0,
                response.headers,
                Buffer.concat(chunks),
                message,
              ),
            );
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(message.body);
  });
}
