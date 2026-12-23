import { type SQL, sql } from "drizzle-orm";
import { completedRefundStatus, recordedPaymentStatuses, storedValuePaymentMethods } from "./money";

const paymentStatuses = sql.join(
  recordedPaymentStatuses.map((status) => sql`${status}`),
  sql`, `,
);

const storedValueMethods = sql.join(
  storedValuePaymentMethods.map((method) => sql`${method}`),
  sql`, `,
);
export const externallyCollectedMovement = sql`method not in (${storedValueMethods})`;
export const netMovement = sql`sum(case when refund then -amount else amount end)`;

/**
 * Each report joins the receipt as c. Filter by client identity and by professional: the
 * receipt's seller or the professional of any of its lines.
 */
export function checkoutReportScope(staffId?: string, clientId?: string) {
  const staff = staffId
    ? sql`and (c.staff_id = ${staffId}::uuid or exists (select 1 from checkout_line scope_line where scope_line.checkout_id = c.id and scope_line.staff_id = ${staffId}::uuid))`
    : sql``;
  const client = clientId
    ? sql`and c.client_id in (select client_identity_ids(${clientId}::uuid))`
    : sql``;
  return sql`${staff} ${client}`;
}

/** The recorded payment and refund events in a half-open reporting period. */
export function recordedCheckoutMovements(fromAt: Date | string, toAt: Date | string, scope: SQL) {
  return sql`
    select c.id as checkout_id, c.client_id, p.method, p.method_label, p.amount_cents::bigint as amount, false as refund
    from checkout_payment p join checkout c on c.id = p.checkout_id
    where p.status in (${paymentStatuses})
      and p.updated_at >= ${fromAt}::timestamptz and p.updated_at < ${toAt}::timestamptz ${scope}
    union all
    select c.id as checkout_id, c.client_id, p.method, p.method_label, r.amount_cents::bigint, true
    from checkout_refund r join checkout_payment p on p.id = r.payment_id
    join checkout c on c.id = p.checkout_id
    where r.status = ${completedRefundStatus}
      and r.updated_at >= ${fromAt}::timestamptz and r.updated_at < ${toAt}::timestamptz ${scope}
  `;
}
