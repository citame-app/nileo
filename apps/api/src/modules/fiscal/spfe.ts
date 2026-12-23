import { fiscalEnvironment, fiscalPlatform } from "./context";
import { managedPath, credentials as loadCredentials } from "./vault";
import { supplierDocument } from "./spfe-doc";
import { registered } from "./spfe-response";
import { xml } from "./verifactu";

import { createPrivateKey, X509Certificate } from "node:crypto";
import { fiscalSettings, type Database } from "@sob/db";
import { idSchema, localDateSchema, taxIdSchema } from "@sob/contracts";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { DomainError } from "../../errors";
import { message, exchange, parseExchangeInvoice } from "./exchange";
import { spfeInvoice, spfeStatus } from "./spfe-doc";
import { spfeCall } from "./spfe-wire";
import { spfeResult, paymentTerms, downloadRequest } from "./spfe-response";
import { fiscalDate } from "./verifactu";

function blocked(message: string): never {
  throw new DomainError("invalid_state", message);
}
export async function preConfig(db: Database) {
  const e = fiscalEnvironment();
  if (
    e.NILEO_SPFE !== "pre" ||
    !!e.NILEO_SPFE_CERT !== !!e.NILEO_SPFE_KEY ||
    e.NILEO_B2B_URL ||
    e.NILEO_B2B_INBOX ||
    e.NILEO_VERIFACTU === "production"
  )
    blocked("SPFE requires an isolated PRE installation");
  const [settings] = await db.select().from(fiscalSettings).limit(1);
  if (!settings?.enabled || settings.environment !== "test" || settings.taxId !== e.NILEO_SPFE_NIF)
    blocked("SPFE test issuer mismatch");
  const platform = fiscalPlatform.getStore();
  if (platform) {
    if (!platform.spfe) blocked("Missing SPFE mTLS binding");
  } else {
    const { cert, key } = await loadCredentials({
      cert: e.NILEO_SPFE_CERT || managedPath(),
      key: e.NILEO_SPFE_KEY || managedPath(),
    });
    const x = new X509Certificate(cert);
    if (
      !x.checkPrivateKey(createPrivateKey(key)) ||
      Date.parse(x.validFrom) > Date.now() ||
      Date.parse(x.validTo) <= Date.now()
    )
      blocked("Invalid SPFE certificate");
  }
  return {
    cert: e.NILEO_SPFE_CERT || managedPath(),
    seal: e.NILEO_SPFE_CERT_TYPE === "seal",
    key: e.NILEO_SPFE_KEY || managedPath(),
    nif: settings.taxId,
    name: settings.legalName,
  };
}

export const downloadSchema = z.object({
  seller: taxIdSchema,
  date: localDateSchema,
  number: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(120),
  requestId: idSchema,
});
export async function downloadPre(
  db: Database,
  input: z.infer<typeof downloadSchema>,
  now: Date,
  call = spfeCall,
) {
  const config = await preConfig(db);
  const files = await call(
    config,
    "DOWNLOADBYID:AccountingCustomerParty",
    downloadRequest(input, now),
  );
  if (files.length !== 1 || !files[0]) blocked("Expected one SPFE invoice");
  const invoice = parseExchangeInvoice(files[0]);
  if (
    invoice.buyer !== config.nif ||
    invoice.reference !== [input.seller, input.date, input.number].join(":")
  )
    blocked("Unexpected SPFE invoice");
  return exchange(
    db,
    message.parse({
      id: input.requestId,
      date: fiscalDate(now),
      body: { state: "invoice", xml: files[0] },
    }),
    "in",
  );
}

export async function submitPre(db: Database, id: string, validateOnly: boolean, call = spfeCall) {
  const config = await preConfig(db);
  const [row] = await db.execute(
    sql`select reference,payload from fiscal_b2b where direction='out' and message_id=${id}::uuid`,
  );
  if (!row) throw new DomainError("not_found", "B2B message not found");
  const { body, date } = message.parse(row.payload);
  const reference = String(row.reference);
  let payload: string;
  const action = body.state === "invoice" ? "SUBMITINVOICE" : "ACCOUNTINGCUSTOMERPARTYACTION";
  if (body.state === "invoice") {
    const inv = parseExchangeInvoice(body.xml);
    if (inv.seller !== config.nif || inv.reference !== reference) blocked("Unexpected invoice");
    payload = spfeInvoice(body.xml);
    const validation = await call(config, "VALIDATEINVOICE", payload);
    if (validation.length !== 1 || !validation[0]) blocked("Missing PRE validation");
    const check = spfeResult(validation[0], reference);
    if (validateOnly || !check.accepted) return { stage: "validation", ...check };
  } else {
    if (validateOnly || !(body.state === "rejected" || body.state === "paid"))
      blocked("SPFE requires rejection or full payment");
    const [origin] = await db.execute(
      sql`select payload from fiscal_b2b where reference=${reference} and state='invoice' and direction='in'`,
    );
    const original = message.parse(origin?.payload).body;
    if (original.state !== "invoice" || parseExchangeInvoice(original.xml).buyer !== config.nif)
      blocked("Unexpected buyer");
    payload = spfeStatus({
      reference,
      state: body.state,
      ...paymentTerms(original.state === "invoice" ? original.xml : "", body.state === "paid"),
      ...(body.reason ? { reason: body.reason } : {}),
      buyer: config.nif,
      id: id.toLowerCase(),
      date,
    });
  }
  return transmit(db, config, id, reference, action, payload, call, action);
}

export const supplierSchema = z.discriminatedUnion("code", [
  z.object({ code: z.literal("SETTLEMENT"), effective: localDateSchema, due: localDateSchema }),
  z.object({ code: z.literal("DEFAULT"), effective: localDateSchema }),
  z.object({
    code: z.literal("CANCELINVOICE"),
    effective: localDateSchema,
    reason: z.string().trim().min(1).max(200),
  }),
]);
export async function supplierPre(
  db: Database,
  id: string,
  input: z.infer<typeof supplierSchema>,
  now: Date,
  call = spfeCall,
) {
  const config = await preConfig(db);
  const [row] = await db.execute(
    sql`select b.reference from fiscal_b2b b join fiscal_spfe_pre a using(message_id) where b.message_id=${id}::uuid and b.direction='out' and b.state='invoice' and a.action='SUBMITINVOICE' and a.state='accepted'`,
  );
  if (!row) blocked("Expected an accepted PRE submission");
  const reference = String(row.reference);
  const [seller, issued, ...parts] = reference.split(":");
  const today = fiscalDate(now);
  if (seller !== config.nif || !issued || input.effective < issued || input.effective > today)
    blocked("Unexpected issuer or date");
  const action = input.code === "CANCELINVOICE" ? input.code : "ACCOUNTINGSUPPLIERPARTYACTION";
  const payload = supplierDocument({
    ...input,
    name: config.name,
    number: parts.join(":"),
    seller,
    issued,
    today,
  });
  return transmit(db, config, id, reference, action, payload, call, input.code);
}
async function transmit(
  db: Database,
  config: Awaited<ReturnType<typeof preConfig>>,
  id: string,
  reference: string,
  action: string,
  payload: string,
  call: typeof spfeCall,
  operation: string,
) {
  const [claim] = await db.execute(
    sql`insert into fiscal_spfe_pre(id,message_id,action,state) values(${crypto.randomUUID()}::uuid,${id}::uuid,${operation},'pending') on conflict do nothing returning id`,
  );
  if (!claim) blocked("Existing SPFE attempt. Check its result before resubmission");
  try {
    const files = await call(config, action, payload);
    if (files.length !== 1 || !files[0]) blocked("Unexpected SPFE acknowledgement");
    const ack = spfeResult(files[0], reference);
    await db.execute(
      sql`update fiscal_spfe_pre set state=${ack.accepted ? "accepted" : "rejected"},response=${files[0]} where id=${claim.id}::uuid`,
    );
    return { stage: "submission", ...ack };
  } catch {
    await db.execute(
      sql`update fiscal_spfe_pre set state='unknown' where id=${claim.id}::uuid and state='pending'`,
    );
    return blocked("Unconfirmed PRE attempt. Reconcile with AEAT before retrying");
  }
}

export const filterSchema = z
  .object({
    role: z.enum(["AccountingCustomerParty", "AccountingSupplierParty"]),
    start: z.iso.datetime({ precision: 0 }),
    end: z.iso.datetime({ precision: 0 }),
    sequence: z
      .string()
      .regex(/^[0-9_]{1,100}$/)
      .optional(),
  })
  .refine((value) => value.start < value.end);
export async function listPre(db: Database, input: z.infer<typeof filterSchema>, call = spfeCall) {
  const config = await preConfig(db);
  const properties = {
    Role: input.role,
    InvoiceCompanyID: config.nif,
    InvoiceRegistrationName: config.name,
    DateFilter: "RegistrationDate",
    RegistrationStartDate: input.start,
    RegistrationEndDate: input.end,
    ...(input.sequence ? { SequenceID: input.sequence } : {}),
  };
  const document = `<eb:MessageProperties xmlns:eb="http://docs.oasis-open.org/ebxml-msg/ebms/v3.0/ns/core/200704/">${Object.entries(
    properties,
  )
    .map(([k, v]) => `<eb:Property name="${k}">${xml(v)}</eb:Property>`)
    .join("")}</eb:MessageProperties>`;
  const files = await call(config, "QUERYBYFILTER", document);
  if (files.length !== 1 || !files[0]) blocked("Unexpected SPFE query response");
  return registered(files[0]);
}
