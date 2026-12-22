import {
  COUNTER_KIND_METHOD,
  type CounterPaymentMethod,
  type CreateCounterPaymentMethod,
  type PaymentMethod,
  type UpdateCounterPaymentMethod,
} from "@sob/contracts";
import { counterPaymentMethod, type Database } from "@sob/db";
import { asc, eq, isNotNull, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";

type Connection = Database | Tx;
type Row = typeof counterPaymentMethod.$inferSelect;

const view = (row: Row): CounterPaymentMethod => ({
  id: row.id,
  builtin: row.builtin,
  name: row.name,
  kind: row.kind,
  enabled: row.enabled,
  position: row.position,
  terminal: row.terminalUrl !== null,
});

/** Same rows as migration 0160; restored if a reset removed them. */
const BUILTINS = [
  { id: "01900000-0000-7000-8000-000000000001", builtin: "cash", kind: "cash", position: 0 },
  {
    id: "01900000-0000-7000-8000-000000000002",
    builtin: "external_card",
    kind: "card",
    position: 1,
  },
] as const;

async function ensureBuiltins(db: Connection) {
  const present = await db
    .select({ builtin: counterPaymentMethod.builtin })
    .from(counterPaymentMethod)
    .where(isNotNull(counterPaymentMethod.builtin));
  if (present.length === BUILTINS.length) return;
  await db
    .insert(counterPaymentMethod)
    .values(BUILTINS.map((row) => ({ ...row })))
    .onConflictDoNothing();
}

/** Writes the built-in rows when missing, so call it outside read-only transactions. */
export async function listCounterMethods(db: Connection): Promise<CounterPaymentMethod[]> {
  await ensureBuiltins(db);
  const rows = await db
    .select()
    .from(counterPaymentMethod)
    .orderBy(asc(counterPaymentMethod.position), asc(counterPaymentMethod.createdAt));
  return rows.map(view);
}

const lockMethods = (tx: Tx) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('counter-payment-methods', 0))`);

export async function createCounterMethod(
  db: Database,
  input: CreateCounterPaymentMethod,
  principal: Principal,
) {
  requirePermission(principal, "manageSettings");
  return db.transaction(async (tx) => {
    await lockMethods(tx);
    await ensureBuiltins(tx);
    const [last] = await tx
      .select({ position: sql<number>`coalesce(max(${counterPaymentMethod.position}), -1)::int` })
      .from(counterPaymentMethod);
    const [row] = await tx
      .insert(counterPaymentMethod)
      .values({
        name: input.name,
        kind: input.kind,
        position: Math.min(1000, (last?.position ?? -1) + 1),
      })
      .returning();
    if (!row) throw new Error("Counter method insert failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.counter_method_created",
      entity: "counter_payment_method",
      entityId: row.id,
      metadata: { name: row.name, kind: row.kind },
    });
    return view(row);
  });
}

export async function updateCounterMethod(
  db: Database,
  id: string,
  input: UpdateCounterPaymentMethod,
  principal: Principal,
) {
  requirePermission(principal, "manageSettings");
  return db.transaction(async (tx) => {
    await lockMethods(tx);
    const [current] = await tx
      .select()
      .from(counterPaymentMethod)
      .where(eq(counterPaymentMethod.id, id))
      .for("update");
    if (!current) throw new DomainError("not_found", "Payment method not found");
    if (input.name === null && !current.builtin)
      throw new DomainError("validation_error", "Added payment methods need a name");
    const [row] = await tx
      .update(counterPaymentMethod)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.position !== undefined ? { position: input.position } : {}),
        updatedAt: new Date(),
      })
      .where(eq(counterPaymentMethod.id, id))
      .returning();
    if (!row) throw new Error("Counter method update failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.counter_method_updated",
      entity: "counter_payment_method",
      entityId: id,
      metadata: {
        fields: Object.keys(input).filter(
          (key) => input[key as keyof UpdateCounterPaymentMethod] !== undefined,
        ),
        name: row.name,
        enabled: row.enabled,
      },
    });
    return view(row);
  });
}

const COUNTER_METHODS: readonly PaymentMethod[] = ["cash", "external_card", "external_other"];

/**
 * The counter method of a manual payment, checked to be enabled and of the payment's kind.
 * Without an explicit method, cash and card use their built-in rows, which may be disabled.
 */
export async function resolveCounterTender(
  tx: Tx,
  method: PaymentMethod,
  counterMethodId: string | undefined,
): Promise<{ counterMethodId: string | null; methodLabel: string | null }> {
  if (!COUNTER_METHODS.includes(method)) return { counterMethodId: null, methodLabel: null };
  const [row] = await tx
    .select()
    .from(counterPaymentMethod)
    .where(
      counterMethodId
        ? eq(counterPaymentMethod.id, counterMethodId)
        : eq(counterPaymentMethod.builtin, method as "cash" | "external_card"),
    )
    .for("share");
  if (!row) {
    if (counterMethodId) throw new DomainError("validation_error", "Unknown payment method");
    // A database without the built-in rows keeps accepting cash and card.
    return { counterMethodId: null, methodLabel: null };
  }
  if (COUNTER_KIND_METHOD[row.kind] !== method)
    throw new DomainError("validation_error", "The payment method does not match its kind");
  if (!row.enabled) throw new DomainError("invalid_state", "This payment method is disabled");
  return { counterMethodId: row.id, methodLabel: row.name };
}
