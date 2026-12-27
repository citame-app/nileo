import type {
  ReportDiscountSource,
  ReportDiscounts,
  ReportFiscal,
  ReportFiscalDocumentKind,
  ReportFiscalSource,
  ReportQuery,
  ReportStaffMethods,
  ReportTips,
} from "@sob/contracts";
import type { Database } from "@sob/db";
import { sql } from "drizzle-orm";
import type { Tx } from "../../tx";
import { completedRefundStatus } from "../commerce/money";
import {
  checkoutReportScope,
  externallyCollectedMovement,
  recordedCheckoutMovements,
} from "../commerce/report-movements";
import { reportDateScope } from "./service";

const snapshot = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
const num = (value: string | number | bigint | null | undefined) => Number(value ?? 0);

/** Splits `total` across `weights` in whole cents (largest remainder), as the fiscal module does. */
export function allocateCents(total: number, weights: number[]) {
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

/* Fiscal report by VAT rate -------------------------------------------------------------- */

type Amounts = { baseCents: number; taxCents: number; totalCents: number; documents: number };
const zero = (): Amounts => ({ baseCents: 0, taxCents: 0, totalCents: 0, documents: 0 });

/**
 * VAT by rate for a period. Issued invoices count by issue date: originals (F1, F2) and
 * rectifying ones (R1, R5). A full invoice replacing a simplified one (F3) is not added again.
 * Settled receipts that were never invoiced (invoicing off, or before it was switched on) count
 * by settlement date, and their completed refunds by refund date, split across the receipt's
 * rates in proportion to its lines (tips are not part of the sale).
 */
export async function reportFiscal(db: Database, query: ReportQuery): Promise<ReportFiscal> {
  const { timezone, fromAt, toAt } = await reportDateScope(db, { ...query, staffId: undefined });
  return db.transaction(async (tx) => {
    const invoiceRows = await tx.execute<{
      kind: ReportFiscalDocumentKind;
      id: string;
      rate: number;
      base: string | number;
      tax: string | number;
    }>(sql`
      select i.kind, i.id, (b->>'taxBasisPoints')::int as rate,
        (b->>'baseCents')::bigint as base, (b->>'taxCents')::bigint as tax
      from fiscal_invoice i
      -- drizzle's plain jsonb columns can hold the array as an encoded JSON string.
      cross join jsonb_array_elements(case when jsonb_typeof(i.breakdown) = 'string'
        then (i.breakdown #>> '{}')::jsonb else i.breakdown end) b
      where i.kind in ('F1', 'F2', 'R1', 'R5')
        and i.issued_at >= ${fromAt}::timestamptz and i.issued_at < ${toAt}::timestamptz
    `);
    const [replaced] = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from fiscal_invoice i
      where i.kind = 'F3' and i.issued_at >= ${fromAt}::timestamptz and i.issued_at < ${toAt}::timestamptz
    `);
    const notInvoiced = sql`c.status <> 'void' and not exists (
      select 1 from fiscal_invoice fi where fi.checkout_id = c.id and fi.kind in ('F1', 'F2'))`;
    const receiptRows = await tx.execute<{
      id: string;
      rate: number;
      gross: string | number;
      tax: string | number;
    }>(sql`
      select c.id, l.tax_basis_points as rate,
        sum(l.quantity * l.unit_amount_cents::bigint - l.discount_cents) as gross,
        sum(l.tax_cents)::bigint as tax
      from checkout c join checkout_line l on l.checkout_id = c.id
      where c.fulfilled_at >= ${fromAt}::timestamptz and c.fulfilled_at < ${toAt}::timestamptz
        and c.total_cents - c.tip_cents > 0 and ${notInvoiced}
      group by c.id, l.tax_basis_points
    `);
    const refunds = await tx.execute<{
      id: string;
      checkout_id: string;
      amount: number;
      taxable: number;
      earlier: string | number;
    }>(sql`
      select r.id, c.id as checkout_id, r.amount_cents as amount,
        c.total_cents - c.tip_cents as taxable,
        coalesce((
          select sum(e.amount_cents) from checkout_refund e
          join checkout_payment ep on ep.id = e.payment_id
          where ep.checkout_id = c.id and e.status = ${completedRefundStatus}
            and (e.updated_at, e.id) < (r.updated_at, r.id)
        ), 0) as earlier
      from checkout_refund r join checkout_payment p on p.id = r.payment_id
      join checkout c on c.id = p.checkout_id
      where r.status = ${completedRefundStatus}
        and r.updated_at >= ${fromAt}::timestamptz and r.updated_at < ${toAt}::timestamptz
        and c.fulfilled_at is not null and ${notInvoiced}
    `);
    const refundIds = [...new Set(refunds.map((row) => row.checkout_id))];
    const weights = refundIds.length
      ? await tx.execute<{ checkout_id: string; rate: number; gross: string | number }>(sql`
          select l.checkout_id, l.tax_basis_points as rate,
            sum(l.quantity * l.unit_amount_cents::bigint - l.discount_cents) as gross
          from checkout_line l
          where l.checkout_id in (${sql.join(
            refundIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
          group by l.checkout_id, l.tax_basis_points
          order by l.checkout_id, l.tax_basis_points desc
        `)
      : [];

    const rates = new Map<number, Amounts & { docs: Set<string> }>();
    const kinds = new Map<ReportFiscalDocumentKind, Amounts & { docs: Set<string> }>();
    const add = (
      kind: ReportFiscalDocumentKind,
      doc: string,
      rate: number,
      base: number,
      tax: number,
    ) => {
      for (const [map, key] of [
        [rates, rate],
        [kinds, kind],
      ] as const) {
        const target = (map as Map<typeof key, Amounts & { docs: Set<string> }>).get(key) ?? {
          ...zero(),
          docs: new Set<string>(),
        };
        target.baseCents += base;
        target.taxCents += tax;
        target.totalCents += base + tax;
        target.docs.add(doc);
        (map as Map<typeof key, Amounts & { docs: Set<string> }>).set(key, target);
      }
    };
    for (const row of invoiceRows) add(row.kind, row.id, row.rate, num(row.base), num(row.tax));
    for (const row of receiptRows)
      add("receipt", row.id, row.rate, num(row.gross) - num(row.tax), num(row.tax));
    for (const refund of refunds) {
      const remaining = refund.taxable - num(refund.earlier);
      const amount = Math.min(refund.amount, remaining);
      if (amount <= 0) continue;
      const parts = weights.filter((w) => w.checkout_id === refund.checkout_id && num(w.gross) > 0);
      const split = allocateCents(
        amount,
        parts.map((w) => num(w.gross)),
      );
      parts.forEach((w, i) => {
        const value = split[i] ?? 0;
        if (!value) return;
        const tax = Math.round((value * w.rate) / (10000 + w.rate));
        add("receipt_refund", refund.id, w.rate, -(value - tax), -tax);
      });
    }
    const view = ({ docs, ...amounts }: Amounts & { docs: Set<string> }) => ({
      ...amounts,
      documents: docs.size,
    });
    const allDocs = new Set([...kinds.values()].flatMap((k) => [...k.docs]));
    const byKind = [...kinds.entries()]
      .map(([kind, value]) => ({ kind, ...view(value) }))
      .sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind));
    const invoices = byKind.some((k) => !k.kind.startsWith("receipt"));
    const receipts = byKind.some((k) => k.kind.startsWith("receipt"));
    const source: ReportFiscalSource =
      invoices && receipts ? "mixed" : invoices ? "invoices" : receipts ? "receipts" : "none";
    const rateRows = [...rates.entries()]
      .map(([taxBasisPoints, value]) => ({ taxBasisPoints, ...view(value) }))
      .sort((a, b) => b.taxBasisPoints - a.taxBasisPoints);
    return {
      from: query.from,
      to: query.to,
      timezone,
      source,
      rates: rateRows,
      byKind,
      totals: {
        baseCents: rateRows.reduce((s, r) => s + r.baseCents, 0),
        taxCents: rateRows.reduce((s, r) => s + r.taxCents, 0),
        totalCents: rateRows.reduce((s, r) => s + r.totalCents, 0),
        documents: allDocs.size,
      },
      replacements: replaced?.n ?? 0,
    };
  }, snapshot);
}
const kindOrder: ReportFiscalDocumentKind[] = ["F1", "F2", "R1", "R5", "receipt", "receipt_refund"];

/* Tips per professional --------------------------------------------------------------------- */

/** Tips on receipts settled in the period, credited to the receipt's professional. */
export async function reportTips(db: Database, query: ReportQuery): Promise<ReportTips> {
  const { fromAt, toAt } = await reportDateScope(db, query);
  const staff = query.staffId ? sql`and c.staff_id = ${query.staffId}::uuid` : sql``;
  const rows = await db.execute<{
    staff_id: string | null;
    display_name: string | null;
    tips: string | number;
    receipts: number;
  }>(sql`
    select c.staff_id, max(sp.display_name) as display_name,
      sum(c.tip_cents)::bigint as tips, count(*)::int as receipts
    from checkout c left join staff_profile sp on sp.id = c.staff_id
    where c.fulfilled_at >= ${fromAt}::timestamptz and c.fulfilled_at < ${toAt}::timestamptz
      and c.status <> 'void' and c.tip_cents > 0 ${staff}
    group by c.staff_id
    order by sum(c.tip_cents) desc, max(sp.display_name) nulls last
  `);
  const out = rows.map((row) => ({
    staffId: row.staff_id,
    displayName: row.display_name,
    tipsCents: num(row.tips),
    receipts: row.receipts,
    averageCents: row.receipts ? Math.round(num(row.tips) / row.receipts) : 0,
  }));
  return {
    from: query.from,
    to: query.to,
    totalCents: out.reduce((s, r) => s + r.tipsCents, 0),
    receipts: out.reduce((s, r) => s + r.receipts, 0),
    rows: out,
  };
}

/* Income per professional and payment method ---------------------------------------------- */

/**
 * Payments minus refunds recorded in the period, by professional and method. Each movement is
 * shared across its receipt in proportion to what every professional sold there; the tip belongs
 * to the receipt's professional. Gift cards, passes and other centres' balances are left out: that
 * money came in when they were sold.
 */
export async function reportStaffMethods(
  db: Database,
  query: ReportQuery,
): Promise<ReportStaffMethods> {
  const { fromAt, toAt } = await reportDateScope(db, query);
  return db.transaction(async (tx) => {
    const movements = sql`(${recordedCheckoutMovements(
      fromAt,
      toAt,
      checkoutReportScope(query.staffId),
    )})`;
    const recorded = await tx.execute<{
      checkout_id: string;
      method: string;
      method_label: string | null;
      amount: string | number;
      refund: boolean;
    }>(sql`
      select checkout_id, method, method_label, amount, refund from ${movements} movements
      where ${externallyCollectedMovement}
      order by checkout_id, refund, amount
    `);
    const shares = recorded.length
      ? await tx.execute<{
          checkout_id: string;
          staff_id: string | null;
          display_name: string | null;
          weight: string | number;
        }>(sql`
          with collected as (
            select distinct checkout_id from ${movements} movements
            where ${externallyCollectedMovement}
          ), sold as (
            select c.id as checkout_id, coalesce(l.staff_id, c.staff_id) as staff_id,
              l.quantity * l.unit_amount_cents::bigint - l.discount_cents as cents
            from collected join checkout c on c.id = collected.checkout_id
            join checkout_line l on l.checkout_id = c.id
            union all
            select c.id, c.staff_id, c.tip_cents::bigint
            from collected join checkout c on c.id = collected.checkout_id
          )
          select sold.checkout_id, sold.staff_id, max(sp.display_name) as display_name,
            sum(sold.cents)::bigint as weight
          from sold left join staff_profile sp on sp.id = sold.staff_id
          group by sold.checkout_id, sold.staff_id
          order by sold.checkout_id, sum(sold.cents) desc, sold.staff_id
        `)
      : [];
    const byCheckout = new Map<string, (typeof shares)[number][]>();
    for (const share of shares)
      byCheckout.set(share.checkout_id, [...(byCheckout.get(share.checkout_id) ?? []), share]);

    type Method = ReportStaffMethods["methods"][number];
    const methods = new Map<string, Method>();
    const people = new Map<
      string,
      { staffId: string | null; displayName: string | null; byMethod: Map<string, number> }
    >();
    for (const movement of recorded) {
      const parts = byCheckout.get(movement.checkout_id) ?? [];
      const weights = parts.map((part) => Math.max(0, num(part.weight)));
      const split = weights.some((weight) => weight > 0)
        ? allocateCents(num(movement.amount), weights)
        : parts.map((_, index) => (index === 0 ? num(movement.amount) : 0));
      const key = JSON.stringify([movement.method, movement.method_label]);
      parts.forEach((part, index) => {
        if (query.staffId && part.staff_id !== query.staffId) return;
        const cents = (movement.refund ? -1 : 1) * (split[index] ?? 0);
        if (!cents) return;
        const method = methods.get(key) ?? {
          method: movement.method,
          methodLabel: movement.method_label,
          netCents: 0,
        };
        method.netCents += cents;
        methods.set(key, method);
        const person = people.get(part.staff_id ?? "") ?? {
          staffId: part.staff_id,
          displayName: part.display_name,
          byMethod: new Map<string, number>(),
        };
        person.byMethod.set(key, (person.byMethod.get(key) ?? 0) + cents);
        people.set(part.staff_id ?? "", person);
      });
    }
    const columns = [...methods.entries()].sort(
      ([a, left], [b, right]) => right.netCents - left.netCents || a.localeCompare(b),
    );
    const rows = [...people.values()]
      .map(({ staffId, displayName, byMethod }) => ({
        staffId,
        displayName,
        totalCents: [...byMethod.values()].reduce((sum, cents) => sum + cents, 0),
        netCents: columns.map(([key]) => byMethod.get(key) ?? 0),
      }))
      .sort(
        (a, b) =>
          b.totalCents - a.totalCents || (a.displayName ?? "").localeCompare(b.displayName ?? ""),
      );
    return {
      from: query.from,
      to: query.to,
      totalCents: rows.reduce((sum, row) => sum + row.totalCents, 0),
      methods: columns.map(([, method]) => method),
      rows,
    };
  }, snapshot);
}

/* Discounts --------------------------------------------------------------------------------- */

type DiscountLine = {
  checkout_id: string;
  kind: string;
  item_id: string | null;
  description: string;
  discount: number;
  membership: boolean;
  staff_id: string | null;
  display_name: string | null;
  reward_kind: "points" | "promotion" | null;
  reward_name: string | null;
  reward_code: string | null;
  reward_cents: number | null;
};

/** Splits each discounted receipt line between its sources: membership, reward, manual. */
export function discountParts(lines: DiscountLine[]) {
  const byCheckout = new Map<string, DiscountLine[]>();
  for (const line of lines)
    byCheckout.set(line.checkout_id, [...(byCheckout.get(line.checkout_id) ?? []), line]);
  const parts: { line: DiscountLine; source: ReportDiscountSource; amount: number }[] = [];
  for (const group of byCheckout.values()) {
    const ordinary = group.filter((line) => !line.membership);
    const ordinaryTotal = ordinary.reduce((s, l) => s + l.discount, 0);
    const first = group[0];
    const rewardTotal = Math.min(first?.reward_cents ?? 0, ordinaryTotal);
    const rewardSource: ReportDiscountSource =
      first?.reward_kind === "points" ? "points" : first?.reward_code ? "code" : "promotion";
    const rewardSplit = allocateCents(
      rewardTotal,
      ordinary.map((l) => l.discount),
    );
    for (const line of group) {
      if (line.membership) {
        parts.push({ line, source: "membership", amount: line.discount });
        continue;
      }
      const reward = rewardSplit[ordinary.indexOf(line)] ?? 0;
      if (reward > 0) parts.push({ line, source: rewardSource, amount: reward });
      if (line.discount - reward > 0)
        parts.push({ line, source: "manual", amount: line.discount - reward });
    }
  }
  return parts;
}

const sourceOrder: ReportDiscountSource[] = ["manual", "promotion", "code", "points", "membership"];

/**
 * Discounts on receipts settled in the period. Lines carry the whole discount; a receipt's
 * reward amount is taken from its lines first, the rest is manual (including the client's
 * personal discount), and membership discounts are marked on the line.
 */
export async function reportDiscounts(db: Database, query: ReportQuery): Promise<ReportDiscounts> {
  const { fromAt, toAt } = await reportDateScope(db, query);
  const lines = await db.transaction(async (tx: Tx) => {
    const rows = await tx.execute<DiscountLine>(sql`
      select c.id as checkout_id, l.kind,
        case l.kind when 'service' then l.service_id when 'product' then l.product_id end as item_id,
        l.description, l.discount_cents as discount, l.membership_period_id is not null as membership,
        coalesce(l.staff_id, c.staff_id) as staff_id, sp.display_name,
        r.kind as reward_kind, r.name as reward_name, r.code as reward_code,
        r.discount_cents as reward_cents
      from checkout c join checkout_line l on l.checkout_id = c.id
      left join checkout_reward r on r.checkout_id = c.id and r.state <> 'released'
      left join staff_profile sp on sp.id = coalesce(l.staff_id, c.staff_id)
      where c.fulfilled_at >= ${fromAt}::timestamptz and c.fulfilled_at < ${toAt}::timestamptz
        and c.status <> 'void' and c.discount_cents > 0 and l.discount_cents > 0
      order by c.id, l.created_at, l.id
    `);
    return [...rows] as DiscountLine[];
  }, snapshot);
  const parts = discountParts(lines).filter(
    (part) => !query.staffId || part.line.staff_id === query.staffId,
  );
  const sources = new Map<ReportDiscountSource, { amountCents: number; receipts: Set<string> }>();
  const promotions = new Map<
    string,
    {
      source: ReportDiscountSource;
      name: string;
      code: string | null;
      amountCents: number;
      receipts: Set<string>;
    }
  >();
  const staff = new Map<
    string,
    {
      staffId: string | null;
      displayName: string | null;
      amountCents: number;
      lines: Set<DiscountLine>;
    }
  >();
  const items = new Map<
    string,
    {
      kind: string;
      itemId: string | null;
      name: string;
      amountCents: number;
      lines: Set<DiscountLine>;
    }
  >();
  for (const { line, source, amount } of parts) {
    const s = sources.get(source) ?? { amountCents: 0, receipts: new Set() };
    s.amountCents += amount;
    s.receipts.add(line.checkout_id);
    sources.set(source, s);
    if (source === "promotion" || source === "code" || source === "points") {
      const key = JSON.stringify([source, line.reward_name, line.reward_code]);
      const p = promotions.get(key) ?? {
        source,
        name: line.reward_name ?? "",
        code: line.reward_code,
        amountCents: 0,
        receipts: new Set(),
      };
      p.amountCents += amount;
      p.receipts.add(line.checkout_id);
      promotions.set(key, p);
    }
    const staffKey = line.staff_id ?? "";
    const st = staff.get(staffKey) ?? {
      staffId: line.staff_id,
      displayName: line.display_name,
      amountCents: 0,
      lines: new Set(),
    };
    st.amountCents += amount;
    st.lines.add(line);
    staff.set(staffKey, st);
    const itemKey = JSON.stringify([line.kind, line.item_id ?? line.description]);
    const it = items.get(itemKey) ?? {
      kind: line.kind,
      itemId: line.item_id,
      name: line.description,
      amountCents: 0,
      lines: new Set(),
    };
    it.amountCents += amount;
    it.lines.add(line);
    items.set(itemKey, it);
  }
  const byAmount = <T extends { amountCents: number }>(a: T, b: T) => b.amountCents - a.amountCents;
  return {
    from: query.from,
    to: query.to,
    totalCents: parts.reduce((s, p) => s + p.amount, 0),
    receipts: new Set(parts.map((p) => p.line.checkout_id)).size,
    bySource: [...sources.entries()]
      .sort((a, b) => sourceOrder.indexOf(a[0]) - sourceOrder.indexOf(b[0]))
      .map(([source, v]) => ({ source, amountCents: v.amountCents, count: v.receipts.size })),
    byPromotion: [...promotions.values()]
      .map(({ receipts, ...v }) => ({ ...v, count: receipts.size }))
      .sort(byAmount),
    byStaff: [...staff.values()]
      .map(({ lines: l, ...v }) => ({ ...v, count: l.size }))
      .sort(byAmount),
    byItem: [...items.values()]
      .map(({ lines: l, ...v }) => ({ ...v, count: l.size }))
      .sort(byAmount),
  };
}
