import {
  type CheckoutInvoices,
  type FiscalInvoice,
  type FiscalInvoicePage,
  type FiscalRecipient,
  type FiscalSettings,
  permissionsFor,
  type UpdateFiscalSettings,
} from "@sob/contracts";
import {
  checkout,
  checkoutLine,
  checkoutPayment,
  checkoutRefund,
  type Database,
  type FiscalInvoiceKind,
  type FiscalInvoiceLine,
  type FiscalTaxBreakdown,
  type FiscalTaxExemption,
  type FiscalTaxRegime,
  fiscalChain,
  fiscalCounter,
  fiscalInvoice,
  fiscalSettings,
  pgErrorCode,
  retailProduct,
  salonSettings,
  service,
} from "@sob/db";
import { and, asc, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import {
  fiscalDate,
  recordHash,
  recordTimestamp,
  registrationPayload,
  verificationUrl,
} from "./verifactu";

/**
 * Fiscal invoices. Settled receipts get a simplified invoice (F2), a full one (F1, or F3
 * replacing the simplified one) when the client gives their tax details, and refunds get
 * rectifying invoices by differences (R5 for simplified, R1 for full). Every record joins one
 * SHA-256 chain, taken under a single lock so numbers and hashes never skip or fork.
 */
export interface FiscalDeps {
  db: Database;
  now: () => Date;
}
type Db = Database | Tx;
type SettingsRow = typeof fiscalSettings.$inferSelect;
type InvoiceRow = typeof fiscalInvoice.$inferSelect;

/** Simplified invoices are allowed up to 3,000 € in hairdressing and beauty (RD 1619/2012). */
export const SIMPLIFIED_LIMIT_CENTS = 300_000;
const PAGE = 50;

async function settingsOf(db: Db): Promise<SettingsRow> {
  const [row] = await db.select().from(fiscalSettings);
  return (
    row ?? {
      id: 1,
      enabled: false,
      legalName: "",
      taxId: "",
      address: "",
      simplifiedSeries: "T",
      fullSeries: "F",
      rectifyingSeries: "R",
      environment: "test",
      enabledAt: null,
      updatedBy: null,
      updatedAt: new Date(0),
    }
  );
}

/* Settings --------------------------------------------------------------------------------- */

export async function getFiscalSettings(deps: FiscalDeps, p: Principal): Promise<FiscalSettings> {
  const perms = permissionsFor(p.role, p.accessPreset);
  if (!perms.manageSettings && !perms.commerce)
    throw new DomainError("forbidden", "Fiscal settings need sales or settings access");
  const row = await settingsOf(deps.db);
  const [count] = await deps.db.select({ n: sql<number>`count(*)::int` }).from(fiscalInvoice);
  return {
    enabled: row.enabled,
    legalName: row.legalName,
    taxId: row.taxId,
    address: row.address,
    simplifiedSeries: row.simplifiedSeries,
    fullSeries: row.fullSeries,
    rectifyingSeries: row.rectifyingSeries,
    environment: row.environment,
    enabledAt: row.enabledAt?.toISOString() ?? null,
    submission: "off",
    invoicesIssued: Number(count?.n ?? 0),
    canManage: perms.manageSettings,
  };
}

export async function updateFiscalSettings(
  deps: FiscalDeps,
  p: Principal,
  input: UpdateFiscalSettings,
): Promise<FiscalSettings> {
  requirePermission(p, "manageSettings");
  const now = deps.now();
  const taxId = input.taxId.toUpperCase().replace(/[\s.-]/g, "");
  await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('fiscal-chain', 0))`);
    const current = await settingsOf(tx);
    const [issued] = await tx.select({ n: sql<number>`count(*)::int` }).from(fiscalInvoice);
    if (Number(issued?.n ?? 0) > 0 && current.taxId && taxId !== current.taxId)
      throw new DomainError(
        "invalid_state",
        "Invoices were already issued with this tax id; a new issuer needs a new installation",
      );
    const values = {
      enabled: input.enabled,
      legalName: input.legalName,
      taxId,
      address: input.address,
      simplifiedSeries: input.simplifiedSeries,
      fullSeries: input.fullSeries,
      rectifyingSeries: input.rectifyingSeries,
      environment: input.environment,
      // Receipts settled from the moment invoicing is switched on are invoiced.
      enabledAt: input.enabled ? (current.enabled ? current.enabledAt : now) : null,
      updatedBy: p.userId,
      updatedAt: now,
    };
    await tx
      .insert(fiscalSettings)
      .values({ id: 1, ...values })
      .onConflictDoUpdate({ target: fiscalSettings.id, set: values });
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "fiscal.settings",
      entity: "fiscal_settings",
      entityId: "1",
      metadata: { enabled: input.enabled, environment: input.environment },
    });
  });
  return getFiscalSettings(deps, p);
}

/* Issuing ---------------------------------------------------------------------------------- */

/** One entry per rate; 0 % bases are split further by exemption cause (none means N1). */
export function breakdownOf(lines: FiscalInvoiceLine[]): FiscalTaxBreakdown[] {
  const byRate = new Map<string, FiscalTaxBreakdown>();
  for (const line of lines) {
    const exemption = line.taxBasisPoints === 0 ? line.exemption : undefined;
    const key = `${line.taxBasisPoints}:${exemption ?? ""}`;
    const entry = byRate.get(key) ?? {
      taxBasisPoints: line.taxBasisPoints,
      baseCents: 0,
      taxCents: 0,
      ...(exemption ? { exemption } : {}),
    };
    entry.baseCents += line.amountCents - line.taxCents;
    entry.taxCents += line.taxCents;
    byRate.set(key, entry);
  }
  return [...byRate.values()].sort(
    (a, b) =>
      b.taxBasisPoints - a.taxBasisPoints || (a.exemption ?? "").localeCompare(b.exemption ?? ""),
  );
}

async function salonTaxRegime(db: Db): Promise<FiscalTaxRegime> {
  const [row] = await db.select({ regime: salonSettings.taxRegime }).from(salonSettings).limit(1);
  return row?.regime ?? "iva";
}

interface IssueSpec {
  kind: FiscalInvoiceKind;
  checkoutId: string;
  refundId?: string;
  corrects?: InvoiceRow;
  recipient: FiscalRecipient | null;
  lines: FiscalInvoiceLine[];
  description: string;
  createdBy: string | null;
  /** Rectifying invoices keep the regime of the invoice they correct. */
  taxRegime?: FiscalTaxRegime;
}

async function issue(tx: Tx, settings: SettingsRow, now: Date, spec: IssueSpec) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('fiscal-chain', 0))`);
  await tx.insert(fiscalChain).values({ id: 1 }).onConflictDoNothing();
  const [chain] = await tx.select().from(fiscalChain).where(eq(fiscalChain.id, 1)).for("update");
  const issueDate = fiscalDate(now);
  const year = Number(issueDate.slice(0, 4));
  const series = spec.kind.startsWith("R")
    ? settings.rectifyingSeries
    : spec.kind === "F2"
      ? settings.simplifiedSeries
      : settings.fullSeries;
  const [counter] = await tx
    .insert(fiscalCounter)
    .values({ series, year, last: 1 })
    .onConflictDoUpdate({
      target: [fiscalCounter.series, fiscalCounter.year],
      set: { last: sql`${fiscalCounter.last} + 1` },
    })
    .returning({ last: fiscalCounter.last });
  const sequenceNumber = counter?.last ?? 1;
  const number = `${series}${year}-${String(sequenceNumber).padStart(6, "0")}`;
  const [previous] = chain?.lastInvoiceId
    ? await tx
        .select({ number: fiscalInvoice.fullNumber, issueDate: fiscalInvoice.issueDate })
        .from(fiscalInvoice)
        .where(eq(fiscalInvoice.id, chain.lastInvoiceId))
    : [];
  const breakdown = breakdownOf(spec.lines);
  const taxRegime = spec.taxRegime ?? (await salonTaxRegime(tx));
  const totalCents = spec.lines.reduce((sum, line) => sum + line.amountCents, 0);
  const taxCents = spec.lines.reduce((sum, line) => sum + line.taxCents, 0);
  const timestamp = recordTimestamp(now);
  const record = {
    issuerTaxId: settings.taxId,
    number,
    issueDate,
    kind: spec.kind,
    taxCents,
    totalCents,
    previousHash: chain?.lastHash ?? null,
    timestamp,
  };
  const hash = recordHash(record);
  const payload = registrationPayload({
    ...record,
    issuerName: settings.legalName,
    description: spec.description,
    recipient: spec.recipient,
    taxRegime,
    breakdown,
    corrects: spec.corrects
      ? { number: spec.corrects.fullNumber, issueDate: spec.corrects.issueDate }
      : null,
    previous: previous ?? null,
    software: {
      name: "Citame",
      id: "CT",
      version: "1.0",
      vendorTaxId: settings.taxId,
      vendorName: settings.legalName,
    },
  });
  const [row] = await tx
    .insert(fiscalInvoice)
    .values({
      kind: spec.kind,
      series,
      year,
      number: sequenceNumber,
      fullNumber: number,
      checkoutId: spec.checkoutId,
      refundId: spec.refundId ?? null,
      correctsId: spec.corrects?.id ?? null,
      issuedAt: now,
      issueDate,
      issuerName: settings.legalName,
      issuerTaxId: settings.taxId,
      issuerAddress: settings.address,
      taxRegime,
      recipient: spec.recipient,
      lines: spec.lines,
      breakdown,
      totalCents,
      taxCents,
      sequence: (chain?.records ?? 0) + 1,
      previousHash: record.previousHash,
      hash,
      recordTimestamp: timestamp,
      qrUrl: verificationUrl(settings.environment, record),
      aeatPayload: payload,
      createdBy: spec.createdBy,
    })
    .returning();
  if (!row) throw new Error("Invoice insert returned no row");
  await tx
    .update(fiscalChain)
    .set({ lastHash: hash, lastInvoiceId: row.id, records: sql`${fiscalChain.records} + 1` })
    .where(eq(fiscalChain.id, 1));
  await recordAudit(tx, {
    actorUserId: spec.createdBy,
    action: "fiscal.invoice",
    entity: "fiscal_invoice",
    entityId: row.id,
    metadata: { number, kind: spec.kind, checkoutId: spec.checkoutId },
  });
  return row;
}

/** Lines of a receipt as invoiced: amounts include tax; tips are not part of the sale. */
async function receiptLines(db: Db, checkoutId: string): Promise<FiscalInvoiceLine[]> {
  const rows = await db
    .select()
    .from(checkoutLine)
    .where(eq(checkoutLine.checkoutId, checkoutId))
    .orderBy(asc(checkoutLine.createdAt), asc(checkoutLine.id));
  const exemptions = await exemptionsOf(db, rows);
  return rows.map((line) => {
    const exemption =
      line.taxBasisPoints === 0
        ? ((line.productId ? exemptions.products.get(line.productId) : undefined) ??
          (line.serviceId ? exemptions.services.get(line.serviceId) : undefined))
        : undefined;
    return {
      description: line.description,
      quantity: line.quantity,
      unitAmountCents: line.unitAmountCents,
      discountCents: line.discountCents,
      amountCents: line.quantity * line.unitAmountCents - line.discountCents,
      taxBasisPoints: line.taxBasisPoints,
      taxCents: line.taxCents,
      ...(exemption ? { exemption } : {}),
    };
  });
}

const isExemption = (value: string | null): value is FiscalTaxExemption =>
  value !== null && /^E[1-6]$/.test(value);

/** Exemption causes of the services and products behind 0 % lines, read when invoicing. */
async function exemptionsOf(
  db: Db,
  rows: { taxBasisPoints: number; productId: string | null; serviceId: string | null }[],
) {
  const zero = rows.filter((row) => row.taxBasisPoints === 0);
  const productIds = [...new Set(zero.flatMap((row) => (row.productId ? [row.productId] : [])))];
  const serviceIds = [...new Set(zero.flatMap((row) => (row.serviceId ? [row.serviceId] : [])))];
  const products = productIds.length
    ? await db
        .select({ id: retailProduct.id, exemption: retailProduct.taxExemption })
        .from(retailProduct)
        .where(inArray(retailProduct.id, productIds))
    : [];
  const services = serviceIds.length
    ? await db
        .select({ id: service.id, exemption: service.taxExemption })
        .from(service)
        .where(inArray(service.id, serviceIds))
    : [];
  const map = (list: { id: string; exemption: string | null }[]) =>
    new Map(
      list.flatMap((row) => (isExemption(row.exemption) ? [[row.id, row.exemption] as const] : [])),
    );
  return { products: map(products), services: map(services) };
}

const invoiceable = (row: typeof checkout.$inferSelect, settings: SettingsRow) =>
  settings.enabled &&
  settings.enabledAt !== null &&
  row.fulfilledAt !== null &&
  row.fulfilledAt >= settings.enabledAt &&
  row.status !== "void" &&
  row.totalCents - row.tipCents > 0;

async function originalOf(db: Db, checkoutId: string) {
  const [row] = await db
    .select()
    .from(fiscalInvoice)
    .where(
      and(eq(fiscalInvoice.checkoutId, checkoutId), inArray(fiscalInvoice.kind, ["F1", "F2"])),
    );
  return row ?? null;
}

const isUnique = (error: unknown) => pgErrorCode(error) === "23505";

/** Simplified invoice of a settled receipt, once; larger receipts wait for a full invoice. */
async function issueOriginal(deps: FiscalDeps, checkoutId: string, createdBy: string | null) {
  try {
    return await deps.db.transaction(async (tx) => {
      const settings = await settingsOf(tx);
      const [row] = await tx.select().from(checkout).where(eq(checkout.id, checkoutId));
      if (!row || !invoiceable(row, settings)) return null;
      if (await originalOf(tx, checkoutId)) return null;
      if (row.totalCents - row.tipCents > SIMPLIFIED_LIMIT_CENTS) return null;
      return issue(tx, settings, deps.now(), {
        kind: "F2",
        checkoutId,
        recipient: null,
        lines: await receiptLines(tx, checkoutId),
        description: "Servicios y productos de peluquería y estética",
        createdBy,
      });
    });
  } catch (error) {
    if (isUnique(error)) return null;
    throw error;
  }
}

/** The invoice a correction applies to: the full one that replaced a simplified one, if any. */
async function currentInvoice(db: Db, original: InvoiceRow) {
  const [replacement] = await db
    .select()
    .from(fiscalInvoice)
    .where(and(eq(fiscalInvoice.correctsId, original.id), eq(fiscalInvoice.kind, "F3")));
  return replacement ?? original;
}

/** Splits `total` across `weights` in whole cents (largest remainder). */
function allocate(total: number, weights: number[]) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map(Math.floor);
  let rest = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((v, i) => [v - Math.floor(v), i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) {
    if (rest <= 0) break;
    out[i] = (out[i] ?? 0) + 1;
    rest--;
  }
  return out;
}

/** Rectifying invoice by differences for a completed refund of an invoiced receipt. */
async function issueRefund(deps: FiscalDeps, refundId: string, createdBy: string | null) {
  try {
    return await deps.db.transaction(async (tx) => {
      const settings = await settingsOf(tx);
      if (!settings.enabled) return null;
      const [refund] = await tx
        .select({
          id: checkoutRefund.id,
          amountCents: checkoutRefund.amountCents,
          status: checkoutRefund.status,
          checkoutId: checkoutPayment.checkoutId,
        })
        .from(checkoutRefund)
        .innerJoin(checkoutPayment, eq(checkoutPayment.id, checkoutRefund.paymentId))
        .where(eq(checkoutRefund.id, refundId));
      if (!refund || refund.status !== "succeeded") return null;
      await tx
        .select({ id: checkout.id })
        .from(checkout)
        .where(eq(checkout.id, refund.checkoutId))
        .for("update");
      const [done] = await tx
        .select({ id: fiscalInvoice.id })
        .from(fiscalInvoice)
        .where(eq(fiscalInvoice.refundId, refundId));
      if (done) return null;
      const original = await originalOf(tx, refund.checkoutId);
      if (!original) return null;
      const target = await currentInvoice(tx, original);
      const corrections = await tx
        .select({ lines: fiscalInvoice.lines })
        .from(fiscalInvoice)
        .where(
          and(eq(fiscalInvoice.checkoutId, refund.checkoutId), isNotNull(fiscalInvoice.refundId)),
        );
      // Refunds of a tip, or beyond what was invoiced, correct nothing.
      const balances = breakdownOf([...target.lines, ...corrections.flatMap((row) => row.lines)]);
      const remaining = balances.reduce((sum, b) => sum + b.baseCents + b.taxCents, 0);
      const amount = Math.min(refund.amountCents, remaining);
      if (amount <= 0) return null;
      const rates = balances.filter((b) => b.baseCents + b.taxCents > 0);
      const parts = allocate(
        amount,
        rates.map((b) => b.baseCents + b.taxCents),
      );
      const lines: FiscalInvoiceLine[] = rates
        .map((b, i) => {
          const value = parts[i] ?? 0;
          const tax = Math.round((value * b.taxCents) / (b.baseCents + b.taxCents));
          return {
            description: `Devolución de la factura ${target.fullNumber}`,
            quantity: 1,
            unitAmountCents: -value,
            discountCents: 0,
            amountCents: -value,
            taxBasisPoints: b.taxBasisPoints,
            taxCents: -tax,
            ...(b.exemption ? { exemption: b.exemption } : {}),
          };
        })
        .filter((line) => line.amountCents !== 0);
      return issue(tx, settings, deps.now(), {
        kind: target.kind === "F2" ? "R5" : "R1",
        checkoutId: refund.checkoutId,
        refundId,
        corrects: target,
        recipient: target.recipient,
        lines,
        taxRegime: target.taxRegime,
        description: `Devolución de la factura ${target.fullNumber}`,
        createdBy,
      });
    });
  } catch (error) {
    if (isUnique(error)) return null;
    throw error;
  }
}

/** Issues what is owed for one receipt: its invoice and the corrections of its refunds. */
async function settleReceipt(deps: FiscalDeps, checkoutId: string, createdBy: string | null) {
  await issueOriginal(deps, checkoutId, createdBy);
  const refunds = await deps.db
    .select({ id: checkoutRefund.id })
    .from(checkoutRefund)
    .innerJoin(checkoutPayment, eq(checkoutPayment.id, checkoutRefund.paymentId))
    .where(and(eq(checkoutPayment.checkoutId, checkoutId), eq(checkoutRefund.status, "succeeded")))
    .orderBy(asc(checkoutRefund.createdAt), asc(checkoutRefund.id));
  for (const refund of refunds) await issueRefund(deps, refund.id, createdBy);
}

/** Background pass: invoices settled receipts and refunds that are still missing one. */
export async function issuePendingInvoices(deps: FiscalDeps, batch = 50) {
  const settings = await settingsOf(deps.db);
  if (!settings.enabled || !settings.enabledAt) return 0;
  const since = settings.enabledAt.toISOString();
  const receipts = await deps.db.execute<{ id: string }>(sql`
    select c.id from checkout c
    where c.fulfilled_at >= ${since}::timestamptz and c.status <> 'void'
      and c.total_cents - c.tip_cents between 1 and ${SIMPLIFIED_LIMIT_CENTS}
      and not exists (select 1 from fiscal_invoice i where i.checkout_id = c.id and i.kind in ('F1', 'F2'))
    order by c.fulfilled_at, c.id limit ${batch}`);
  const refunds = await deps.db.execute<{ id: string }>(sql`
    select r.id from checkout_refund r
    join checkout_payment p on p.id = r.payment_id
    where r.status = 'succeeded'
      and (select sum(i.total_cents) from fiscal_invoice i
           where i.checkout_id = p.checkout_id and (i.kind in ('F1', 'F2') or i.refund_id is not null)) > 0
      and not exists (select 1 from fiscal_invoice i where i.refund_id = r.id)
    order by r.updated_at, r.id limit ${batch}`);
  let issued = 0;
  for (const row of receipts) if (await issueOriginal(deps, row.id, null)) issued++;
  for (const row of refunds) if (await issueRefund(deps, row.id, null)) issued++;
  return issued;
}

/* Reading ---------------------------------------------------------------------------------- */

async function present(db: Db, rows: InvoiceRow[]): Promise<FiscalInvoice[]> {
  const ids = rows.map((r) => r.id);
  const correctedIds = rows.flatMap((r) => (r.correctsId ? [r.correctsId] : []));
  const columns = {
    id: fiscalInvoice.id,
    number: fiscalInvoice.fullNumber,
    kind: fiscalInvoice.kind,
    correctsId: fiscalInvoice.correctsId,
  };
  const related = [
    ...(correctedIds.length
      ? await db.select(columns).from(fiscalInvoice).where(inArray(fiscalInvoice.id, correctedIds))
      : []),
    ...(ids.length
      ? await db
          .select(columns)
          .from(fiscalInvoice)
          .where(and(eq(fiscalInvoice.kind, "F3"), inArray(fiscalInvoice.correctsId, ids)))
      : []),
  ];
  const numberOf = new Map(related.map((r) => [r.id, r.number]));
  const replacedBy = new Map(
    related
      .filter((r) => r.kind === "F3" && r.correctsId)
      .map((r) => [r.correctsId as string, r.number]),
  );
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    number: row.fullNumber,
    checkoutId: row.checkoutId,
    refundId: row.refundId,
    corrects: row.correctsId ? (numberOf.get(row.correctsId) ?? null) : null,
    replacedBy: replacedBy.get(row.id) ?? null,
    issuedAt: row.issuedAt.toISOString(),
    issueDate: row.issueDate,
    issuer: { name: row.issuerName, taxId: row.issuerTaxId, address: row.issuerAddress },
    taxRegime: row.taxRegime,
    recipient: row.recipient,
    lines: row.lines,
    breakdown: row.breakdown,
    totalCents: row.totalCents,
    taxCents: row.taxCents,
    hash: row.hash,
    previousHash: row.previousHash,
    recordTimestamp: row.recordTimestamp,
    qrUrl: row.qrUrl,
    aeatStatus: row.aeatStatus,
  }));
}

async function receiptView(
  deps: FiscalDeps,
  checkoutId: string,
  canIssue: boolean,
): Promise<CheckoutInvoices> {
  const settings = await settingsOf(deps.db);
  const [row] = await deps.db.select().from(checkout).where(eq(checkout.id, checkoutId));
  if (!row) throw new DomainError("not_found", "Receipt not found");
  const rows = await deps.db
    .select()
    .from(fiscalInvoice)
    .where(eq(fiscalInvoice.checkoutId, checkoutId))
    .orderBy(asc(fiscalInvoice.sequence));
  const original = rows.find((r) => r.kind === "F1" || r.kind === "F2");
  const replaced = rows.some((r) => r.kind === "F3");
  const rectified = rows.some((r) => r.refundId);
  const eligibleLater =
    settings.enabled && row.status !== "void" && row.totalCents - row.tipCents > 0 && !original;
  return {
    enabled: settings.enabled,
    pending:
      eligibleLater && (!row.fulfilledAt || row.totalCents - row.tipCents > SIMPLIFIED_LIMIT_CENTS),
    invoices: await present(deps.db, rows),
    canIssueFull:
      canIssue &&
      settings.enabled &&
      row.fulfilledAt !== null &&
      (settings.enabledAt === null || row.fulfilledAt >= settings.enabledAt) &&
      row.totalCents - row.tipCents > 0 &&
      (!original || (original.kind === "F2" && !replaced && !rectified)),
  };
}

export async function checkoutInvoices(deps: FiscalDeps, p: Principal, checkoutId: string) {
  requirePermission(p, "commerce");
  await settleReceipt(deps, checkoutId, p.userId);
  return receiptView(deps, checkoutId, true);
}

/** A client's own receipt; merged client records see each other's receipts. */
export async function ownCheckoutInvoices(deps: FiscalDeps, p: Principal, checkoutId: string) {
  if (p.role !== "client" || !p.clientId) throw new DomainError("forbidden", "Clients only");
  const [mine] = await deps.db.execute<{ ok: boolean }>(sql`
    select client_root_id(c.client_id) = client_root_id(${p.clientId}::uuid) as ok
    from checkout c where c.id = ${checkoutId}::uuid and c.client_id is not null`);
  if (!mine?.ok) throw new DomainError("not_found", "Receipt not found");
  await settleReceipt(deps, checkoutId, null);
  return receiptView(deps, checkoutId, false);
}

/** Full invoice with the client's tax details: F1 for an uninvoiced receipt, F3 otherwise. */
export async function issueFullInvoice(
  deps: FiscalDeps,
  p: Principal,
  checkoutId: string,
  recipient: FiscalRecipient,
) {
  requirePermission(p, "commerce");
  const view = await receiptView(deps, checkoutId, true);
  if (!view.canIssueFull)
    throw new DomainError(
      "invalid_state",
      "This receipt cannot get a full invoice: it is not settled, already has one or was refunded",
    );
  try {
    await deps.db.transaction(async (tx) => {
      const settings = await settingsOf(tx);
      const original = await originalOf(tx, checkoutId);
      await issue(tx, settings, deps.now(), {
        kind: original ? "F3" : "F1",
        checkoutId,
        ...(original ? { corrects: original, taxRegime: original.taxRegime } : {}),
        recipient,
        lines: original ? original.lines : await receiptLines(tx, checkoutId),
        description: original
          ? `Factura completa en sustitución de ${original.fullNumber}`
          : "Servicios y productos de peluquería y estética",
        createdBy: p.userId,
      });
    });
  } catch (error) {
    if (!isUnique(error)) throw error;
    throw new DomainError("invalid_state", "This receipt already has a full invoice");
  }
  return receiptView(deps, checkoutId, true);
}

/** Recomputes every record's hash in chain order. */
async function chainValid(db: Db) {
  const rows = await db
    .select({
      issuerTaxId: fiscalInvoice.issuerTaxId,
      number: fiscalInvoice.fullNumber,
      issueDate: fiscalInvoice.issueDate,
      kind: fiscalInvoice.kind,
      taxCents: fiscalInvoice.taxCents,
      totalCents: fiscalInvoice.totalCents,
      previousHash: fiscalInvoice.previousHash,
      timestamp: fiscalInvoice.recordTimestamp,
      hash: fiscalInvoice.hash,
    })
    .from(fiscalInvoice)
    .orderBy(asc(fiscalInvoice.sequence));
  let previous: string | null = null;
  for (const row of rows) {
    if (row.previousHash !== previous || recordHash(row) !== row.hash) return false;
    previous = row.hash;
  }
  return true;
}

export async function listInvoices(
  deps: FiscalDeps,
  p: Principal,
  query: { from?: string; to?: string; page: number },
): Promise<FiscalInvoicePage> {
  requirePermission(p, "financialReports");
  const where = and(
    query.from ? gte(fiscalInvoice.issueDate, query.from) : undefined,
    query.to ? lte(fiscalInvoice.issueDate, query.to) : undefined,
  );
  const [count] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(fiscalInvoice)
    .where(where);
  const total = Number(count?.n ?? 0);
  const page = Math.min(query.page, Math.max(1, Math.ceil(total / PAGE)));
  const rows = await deps.db
    .select()
    .from(fiscalInvoice)
    .where(where)
    .orderBy(sql`${fiscalInvoice.sequence} desc`)
    .limit(PAGE)
    .offset((page - 1) * PAGE);
  return {
    invoices: await present(deps.db, rows),
    page,
    pageSize: PAGE,
    total,
    chainValid: await chainValid(deps.db),
  };
}
