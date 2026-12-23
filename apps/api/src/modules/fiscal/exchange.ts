import { DOMParser, type Element } from "@xmldom/xmldom";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { fiscalSettings, type Database } from "@sob/db";
import { DomainError } from "../../errors";
import { taxIdSchema } from "@sob/contracts";

export const message = z.object({
  id: z.uuid(),
  date: z.iso.date(),
  body: z.discriminatedUnion("state", [
    z.object({ state: z.literal("invoice"), xml: z.string().min(1).max(900000) }),
    z.object({
      state: z.enum(["accepted", "rejected", "paid", "partial"]),
      reference: z.string().min(1).max(250),
      reason: z.string().trim().min(1).max(300).optional(),
      amount: z.number().int().positive().safe().optional(),
    }),
  ]),
});
type Message = z.infer<typeof message>;
function invalid(): never {
  throw new DomainError("invalid_state", "Invalid B2B document or transition");
}
export function parseExchangeInvoice(source: string) {
  try {
    if (/<!DOCTYPE|<!ENTITY|\u0000/.test(source)) invalid();
    const root = new DOMParser({ onError: invalid }).parseFromString(
      source,
      "application/xml",
    ).documentElement!;
    const ns = "urn:oasis:names:specification:ubl:schema:xsd:";
    if (
      !["Invoice", "CreditNote"].includes(root.localName ?? "") ||
      root.namespaceURI !== ns + root.localName + "-2"
    )
      invalid();
    function path(...names: string[]) {
      let e: Element = root;
      for (const n of names) {
        const uri =
          ns +
          ("ID IssueDate CompanyID TaxInclusiveAmount".split(" ").includes(n)
            ? "CommonBasicComponents"
            : "CommonAggregateComponents") +
          "-2";
        const nodes = Array.from(e.childNodes).filter(
          (x): x is Element =>
            x.nodeType === 1 &&
            (x as Element).localName === n &&
            (x as Element).namespaceURI === uri,
        );
        if (nodes.length !== 1) invalid();
        e = nodes[0]!;
      }
      return e;
    }
    const party = (role: string) =>
      taxIdSchema.parse(
        path(
          "Accounting" + role + "Party",
          "Party",
          "PartyLegalEntity",
          "CompanyID",
        ).textContent?.trim(),
      );
    const seller = party("Supplier"),
      buyer = party("Customer");
    const number = z.string().trim().min(1).max(100).parse(path("ID").textContent);
    const date = z.iso.date().parse(path("IssueDate").textContent);
    const total = path("LegalMonetaryTotal", "TaxInclusiveAmount");
    const value = total.textContent ?? "";
    if (
      total.getAttribute("currencyID") !== "EUR" ||
      !/^\d{1,12}\.\d{2}$/.test(value) ||
      seller === buyer
    )
      invalid();
    return {
      reference: [seller, date, number].join(":"),
      seller,
      buyer,
      total: Number(value.replace(".", "")),
    };
  } catch {
    return invalid();
  }
}
export async function exchange(db: Database, m: Message, direction: "in" | "out") {
  const b = m.body;
  const invoice = b.state === "invoice" ? parseExchangeInvoice(b.xml) : null;
  const ref = b.state === "invoice" ? invoice!.reference : b.reference;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ref},1))`);
    const prior = await tx.execute(
      sql`select direction,state,payload,message_id from fiscal_b2b where reference=${ref} order by seq`,
    );
    const duplicate = await tx.execute(
      sql`select message_id from fiscal_b2b where message_id=${m.id} and direction=${direction} and payload=${JSON.stringify(m)}::text::jsonb`,
    );
    if (duplicate.length) return { reference: ref, id: m.id };
    const [settings] = await tx.select().from(fiscalSettings).limit(1);
    if (invoice) {
      if (prior.length || settings?.taxId !== (direction === "in" ? invoice.buyer : invoice.seller))
        invalid();
    } else if (b.state !== "invoice") {
      const first = prior[0];
      if (
        !first ||
        first.direction === direction ||
        prior.some((r) => r.state === "paid" || r.state === "rejected")
      )
        invalid();
      const original = parseExchangeInvoice((first.payload as { body: { xml: string } }).body.xml);
      if (settings?.taxId !== (direction === "in" ? original.seller : original.buyer)) invalid();
      if (b.state === "accepted" || b.state === "rejected") {
        if (prior.length !== 1 || b.amount !== undefined || (b.state === "rejected" && !b.reason))
          invalid();
      } else {
        const paid = prior.reduce(
          (sum, r) => sum + ((r.payload as { body: { amount?: number } }).body.amount ?? 0),
          0,
        );
        if (
          !b.amount ||
          (b.state === "paid"
            ? paid + b.amount !== original.total
            : paid + b.amount >= original.total)
        )
          invalid();
      }
    }
    const inserted = await tx.execute(
      sql`insert into fiscal_b2b(message_id,reference,direction,state,payload) values(${m.id},${ref},${direction},${b.state},${JSON.stringify(m)}::text::jsonb) on conflict do nothing returning seq`,
    );
    if (!inserted.length) invalid();
    return { reference: ref, id: m.id };
  });
}

export async function sendPending(
  db: Database,
  url: string,
  token: string,
  send: typeof fetch = fetch,
  messageId?: string,
) {
  if (new URL(url).protocol !== "https:" || !token) invalid();
  const pending = await db.execute(
    sql`select a.* from fiscal_b2b a left join fiscal_b2b_receipt r using(message_id)
        where a.direction='out' and r.message_id is null
          ${messageId === undefined ? sql`` : sql`and a.message_id=${messageId}`}
          and not exists(select 1 from fiscal_b2b b left join fiscal_b2b_receipt br using(message_id)
            where b.reference=a.reference and b.direction='out' and b.seq<a.seq and br.message_id is null)
        order by a.seq limit 10`,
  );
  for (const row of pending) {
    const response = await send(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
        "Idempotency-Key": String(row.message_id),
      },
      body: JSON.stringify(row.payload),
    });
    if (!response.ok) continue;
    const ack = z
      .object({ id: z.uuid(), receipt: z.string().trim().min(1).max(500) })
      .parse(await response.json());
    if (ack.id !== row.message_id) invalid();
    await db.execute(
      sql`insert into fiscal_b2b_receipt(message_id,receipt) values(${ack.id},${ack.receipt}) on conflict do nothing`,
    );
  }
}

export async function receivePending(
  db: Database,
  url: string,
  token: string,
  send: typeof fetch = fetch,
) {
  if (new URL(url).protocol !== "https:" || !token) invalid();
  const headers = { Authorization: "Bearer " + token };
  const res = await send(url, { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!res.ok) invalid();
  const items = z
    .array(message)
    .max(10)
    .parse(await res.json());
  for (const item of items) {
    await exchange(db, item, "in");
    const ack = await send(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ received: item.id }),
    });
    if (!ack.ok) invalid();
  }
}
