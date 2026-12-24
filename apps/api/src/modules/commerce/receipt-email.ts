import type { Checkout, ReceiptEmailInput } from "@sob/contracts";
import { clientProfile, type Database, fiscalInvoice, user } from "@sob/db";
import { desc, eq, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { enqueueAccountEmail } from "../../auth/outbox";
import type { Principal } from "../../auth/principal";
import type { AppConfig } from "../../config";
import { DomainError } from "../../errors";
import type { Locale } from "../../notifications/templates";
import type { Tx } from "../../tx";
import { getSalonSettings } from "../settings/service";
import { getCheckoutInTransaction, saleRow } from "./service";

type Connection = Database | Tx;

const METHOD_NAMES: Record<Locale, Record<string, string>> = {
  "es-ES": {
    cash: "Efectivo",
    external_card: "Tarjeta",
    external_other: "Otro método",
    online_card: "Tarjeta en línea",
    online_bizum: "Bizum",
    gift_card: "Tarjeta regalo",
    package: "Bono",
    membership: "Suscripción",
    chain: "Saldo de otro centro",
  },
  en: {
    cash: "Cash",
    external_card: "Card",
    external_other: "Other method",
    online_card: "Online card",
    online_bizum: "Bizum",
    gift_card: "Gift card",
    package: "Package",
    membership: "Membership",
    chain: "Balance from another centre",
  },
};

const COPY = {
  "es-ES": {
    receipt: "Recibo",
    discount: "Descuento",
    tip: "Propina",
    total: "Total",
    paid: "Pagado",
    simplified: "Factura simplificada",
    full: "Factura",
    verify: "Cotejo en la Agencia Tributaria",
  },
  en: {
    receipt: "Receipt",
    discount: "Discount",
    tip: "Tip",
    total: "Total",
    paid: "Paid",
    simplified: "Simplified invoice",
    full: "Invoice",
    verify: "Tax Agency verification",
  },
} as const;

/** Address of the receipt's client: the profile email or the client's login. */
async function clientEmail(db: Connection, clientId: string | null) {
  if (!clientId) return null;
  const [row] = await db
    .select({ email: clientProfile.email, login: user.email, locale: clientProfile.locale })
    .from(clientProfile)
    .leftJoin(user, eq(user.id, clientProfile.userId))
    .where(eq(clientProfile.id, sql`client_root_id(${clientId}::uuid)`));
  return row ? { email: row.email ?? row.login ?? null, locale: row.locale } : null;
}

export async function receiptRecipient(db: Database, id: string, principal: Principal) {
  return db.transaction(
    async (tx) => {
      const sale = await saleRow(tx, id, principal);
      return { email: (await clientEmail(tx, sale.clientId))?.email ?? null };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function receiptLines(
  locale: Locale,
  receipt: Checkout,
  timezone: string,
  invoice: { kind: string; number: string; qrUrl: string } | undefined,
  footer: string | null,
) {
  const c = COPY[locale];
  const money = (cents: number) =>
    new Intl.NumberFormat(locale, { style: "currency", currency: "EUR" }).format(cents / 100);
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: timezone,
  }).format(new Date(receipt.createdAt));
  const paid = receipt.payments.filter((p) => p.status === "succeeded");
  return [
    `${c.receipt} ${receipt.id.slice(0, 8).toUpperCase()} · ${date}`,
    ...receipt.lines.map(
      (line) =>
        `${line.quantity} × ${line.description}: ${money(line.quantity * line.unitAmountCents - (line.discountCents ?? 0))}`,
    ),
    ...(receipt.discountCents > 0 ? [`${c.discount}: −${money(receipt.discountCents)}`] : []),
    ...(receipt.tipCents > 0 ? [`${c.tip}: ${money(receipt.tipCents)}`] : []),
    `${c.total}: ${money(receipt.totalCents)}`,
    ...paid.map(
      (p) =>
        `${c.paid} · ${p.methodLabel ?? METHOD_NAMES[locale][p.method] ?? p.method}: ${money(p.amountCents)}`,
    ),
    ...(invoice
      ? [
          `${invoice.kind === "F2" ? c.simplified : c.full} ${invoice.number}`,
          `${c.verify}: ${invoice.qrUrl}`,
        ]
      : []),
    ...(footer ? [footer] : []),
  ];
}

/**
 * Queues the receipt email in the account email outbox. The client's own address is used when
 * none is given. One send per address and minute; the route adds a per-operator limit.
 */
export async function sendReceiptEmail(
  db: Database,
  config: Pick<AppConfig, "notifications">,
  id: string,
  input: ReceiptEmailInput,
  principal: Principal,
  now = new Date(),
) {
  const { notifications } = config;
  return db.transaction(async (tx) => {
    const sale = await saleRow(tx, id, principal);
    if (sale.status === "void")
      throw new DomainError("invalid_state", "A void receipt cannot be sent");
    const client = await clientEmail(tx, sale.clientId);
    const to = input.email ?? client?.email;
    if (!to) throw new DomainError("invalid_state", "The client has no email address");
    const locale: Locale = client?.locale === "en" ? "en" : notifications.defaultLocale;
    const settings = await getSalonSettings(tx);
    const receipt = await getCheckoutInTransaction(tx, id, principal);
    const [invoice] = await tx
      .select({
        kind: fiscalInvoice.kind,
        number: fiscalInvoice.fullNumber,
        qrUrl: fiscalInvoice.qrUrl,
      })
      .from(fiscalInvoice)
      .where(
        sql`${fiscalInvoice.checkoutId} = ${id}::uuid and ${fiscalInvoice.refundId} is null and ${fiscalInvoice.kind} in ('F1', 'F2', 'F3')`,
      )
      .orderBy(desc(fiscalInvoice.sequence))
      .limit(1);
    const status = await enqueueAccountEmail(
      tx,
      notifications.signingSecret,
      {
        kind: "receipt",
        to,
        url: `${notifications.publicUrl}/account`,
        locale,
        expiresInMinutes: 7 * 24 * 60,
        idempotencyKey: `receipt:${id}:${to.toLowerCase()}:${now.toISOString()}:${crypto.randomUUID()}`,
        details: receiptLines(locale, receipt, settings.timezone, invoice, settings.receiptFooter),
      },
      { now },
    );
    if (status !== "queued")
      throw new DomainError("rate_limited", "This receipt was just sent to that address");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.receipt_emailed",
      entity: "checkout",
      entityId: id,
      metadata: { toClientEmail: to.toLowerCase() === client?.email?.toLowerCase() },
    });
    return { status: "queued" as const, email: to };
  });
}
