import {
  permissionsFor,
  type ServiceUsageInput,
  type ServiceUsageList,
  serviceUsageInputSchema,
} from "@sob/contracts";
import {
  appointmentProductUsage,
  appointmentService,
  type Database,
  productUsageCarry,
  retailProduct,
  service,
  serviceProductUsage,
  stockMovement,
} from "@sob/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { requireCurrentInventoryWriter } from "./service";

/** Quantities are stored with three decimals; arithmetic runs on whole thousandths. */
const MILLI = 1000;
const toMilli = (value: string) => Math.round(Number(value) * MILLI);
const fromMilli = (value: number) => String(value / MILLI);

type UsageRow = ServiceUsageList["services"][number]["products"][number];

/** Products per service, read in one query and grouped in one pass. */
async function usageByService(db: Database, serviceId?: string) {
  const rows = await db
    .select({
      serviceId: serviceProductUsage.serviceId,
      productId: serviceProductUsage.productId,
      quantity: serviceProductUsage.quantity,
      name: retailProduct.name,
      unitLabel: retailProduct.unitLabel,
      active: retailProduct.active,
    })
    .from(serviceProductUsage)
    .innerJoin(retailProduct, eq(retailProduct.id, serviceProductUsage.productId))
    .where(serviceId ? eq(serviceProductUsage.serviceId, serviceId) : undefined)
    .orderBy(asc(serviceProductUsage.sortOrder), asc(retailProduct.name));
  const grouped = new Map<string, UsageRow[]>();
  for (const { serviceId: owner, quantity, ...usage } of rows) {
    const list = grouped.get(owner) ?? [];
    list.push({ ...usage, quantity: fromMilli(toMilli(quantity)) });
    grouped.set(owner, list);
  }
  return grouped;
}

const serviceName = (row: { name: string; optionLabel: string | null }) =>
  row.optionLabel ? `${row.name} · ${row.optionLabel}` : row.name;

export async function listServiceUsage(
  db: Database,
  principal: Principal,
): Promise<ServiceUsageList> {
  requirePermission(principal, "readInventory");
  const [services, usage] = await Promise.all([
    db
      .select({ id: service.id, name: service.name, optionLabel: service.optionLabel })
      .from(service)
      .where(and(isNull(service.deletedAt), eq(service.active, true)))
      .orderBy(asc(service.sortOrder), asc(service.name), asc(service.id)),
    usageByService(db),
  ]);
  return {
    services: services.map((row) => ({
      serviceId: row.id,
      serviceName: serviceName(row),
      products: usage.get(row.id) ?? [],
    })),
    canManage: permissionsFor(principal.role, principal.accessPreset).writeInventory,
  };
}

export async function setServiceUsage(
  db: Database,
  serviceId: string,
  raw: ServiceUsageInput,
  principal: Principal,
) {
  requirePermission(principal, "writeInventory");
  const input = serviceUsageInputSchema.parse(raw);
  const target = await db.transaction(async (tx) => {
    const writer = await requireCurrentInventoryWriter(tx, principal.userId);
    const [target] = await tx
      .select({ id: service.id, name: service.name, optionLabel: service.optionLabel })
      .from(service)
      .where(and(eq(service.id, serviceId), isNull(service.deletedAt)))
      .for("update");
    if (!target) throw new DomainError("not_found", "Service not found");
    const ids = input.products.map((row) => row.productId);
    const products = ids.length
      ? await tx
          .select({ id: retailProduct.id, active: retailProduct.active })
          .from(retailProduct)
          .where(inArray(retailProduct.id, ids))
      : [];
    const previous = await tx
      .select({ productId: serviceProductUsage.productId })
      .from(serviceProductUsage)
      .where(eq(serviceProductUsage.serviceId, serviceId));
    const kept = new Set(previous.map((row) => row.productId));
    // An archived product can stay on a service it was already on, but cannot be added.
    const found = new Map(products.map((row) => [row.id, row]));
    for (const id of ids) {
      const product = found.get(id);
      if (!product || (!product.active && !kept.has(id)))
        throw new DomainError("not_found", "Product not found");
    }
    await tx.delete(serviceProductUsage).where(eq(serviceProductUsage.serviceId, serviceId));
    if (input.products.length)
      await tx.insert(serviceProductUsage).values(
        input.products.map((row, index) => ({
          serviceId,
          productId: row.productId,
          quantity: row.quantity,
          sortOrder: index,
        })),
      );
    await recordAudit(tx, {
      actorUserId: writer.userId,
      action: "inventory.service_usage.update",
      entity: "service",
      entityId: serviceId,
      metadata: { products: input.products.length },
    });
    return target;
  });
  const usage = await usageByService(db, serviceId);
  return { serviceId, serviceName: serviceName(target), products: usage.get(serviceId) ?? [] };
}

/**
 * Carried fractions of the given products. Every writer locks the product rows first, so the
 * carries need no lock of their own.
 */
async function readCarries(tx: Tx, productIds: string[]) {
  const rows = await tx
    .select()
    .from(productUsageCarry)
    .where(inArray(productUsageCarry.productId, productIds));
  return new Map(rows.map((row) => [row.productId, toMilli(row.carry)]));
}

async function saveCarries(tx: Tx, carries: { productId: string; carry: number }[]) {
  if (!carries.length) return;
  await tx
    .insert(productUsageCarry)
    .values(carries.map(({ productId, carry }) => ({ productId, carry: fromMilli(carry) })))
    .onConflictDoUpdate({
      target: productUsageCarry.productId,
      set: { carry: sql`excluded.carry` },
    });
}

/** Locks products in ID order, the order every multi-product inventory path uses. */
async function lockProducts(tx: Tx, productIds: string[]) {
  const rows = await tx
    .select()
    .from(retailProduct)
    .where(inArray(retailProduct.id, productIds))
    .orderBy(asc(retailProduct.id))
    .for("update");
  return rows;
}

async function changeStock(tx: Tx, changes: { productId: string; delta: number }[]) {
  for (const { productId, delta } of changes)
    await tx
      .update(retailProduct)
      .set({
        stockOnHand: sql`${retailProduct.stockOnHand} + ${delta}`,
        version: sql`${retailProduct.version} + 1`,
      })
      .where(eq(retailProduct.id, productId));
}

/**
 * Takes the products configured on each service of a completed appointment from stock.
 * Fractions add up per product and a unit leaves stock once they reach it. Stock already held by
 * open sales is never taken; whatever is missing is skipped, so completing a visit never fails.
 * A visit whose services use no product costs a single query.
 */
export async function consumeAppointmentProducts(tx: Tx, appointmentId: string) {
  const usage = await tx
    .select({ productId: serviceProductUsage.productId, quantity: serviceProductUsage.quantity })
    .from(appointmentService)
    .innerJoin(serviceProductUsage, eq(serviceProductUsage.serviceId, appointmentService.serviceId))
    .where(eq(appointmentService.appointmentId, appointmentId));
  if (!usage.length) return;
  const totals = new Map<string, number>();
  for (const row of usage)
    totals.set(row.productId, (totals.get(row.productId) ?? 0) + toMilli(row.quantity));
  const ids = [...totals.keys()];
  const products = await lockProducts(tx, ids);
  const [taken, carries] = await Promise.all([
    tx
      .select({ productId: appointmentProductUsage.productId })
      .from(appointmentProductUsage)
      .where(
        and(
          eq(appointmentProductUsage.appointmentId, appointmentId),
          inArray(appointmentProductUsage.productId, ids),
          isNull(appointmentProductUsage.reversedAt),
        ),
      ),
    readCarries(tx, ids),
  ]);
  const done = new Set(taken.map((row) => row.productId));
  const plan = products
    .filter((product) => !done.has(product.id))
    .map((product) => {
      const quantity = totals.get(product.id) ?? 0;
      const total = (carries.get(product.id) ?? 0) + quantity;
      const units = Math.floor(total / MILLI);
      const free = product.stockOnHand - product.stockAllocated - product.stockReserved;
      return {
        product,
        quantity,
        units,
        deducted: Math.max(0, Math.min(units, free)),
        carry: total - units * MILLI,
      };
    });
  if (!plan.length) return;
  await saveCarries(
    tx,
    plan.map((row) => ({ productId: row.product.id, carry: row.carry })),
  );
  const records = await tx
    .insert(appointmentProductUsage)
    .values(
      plan.map((row) => ({
        appointmentId,
        productId: row.product.id,
        quantity: fromMilli(row.quantity),
        units: row.units,
        deducted: row.deducted,
      })),
    )
    .returning({ id: appointmentProductUsage.id, productId: appointmentProductUsage.productId });
  const recordOf = new Map(records.map((row) => [row.productId, row.id]));
  const moved = plan.filter((row) => row.deducted > 0);
  if (!moved.length) return;
  await changeStock(
    tx,
    moved.map((row) => ({ productId: row.product.id, delta: -row.deducted })),
  );
  await tx.insert(stockMovement).values(
    moved.map((row) => ({
      productId: row.product.id,
      quantityDelta: -row.deducted,
      kind: "consume",
      reason: "Used in a completed appointment",
      unitCostCents: row.product.costCents,
      idempotencyKey: `usage-${recordOf.get(row.product.id)}`,
      requestHash: appointmentId,
    })),
  );
}

/**
 * A whole unit completed by several visits may have been skipped for lack of stock, or
 * returned when a different visit was corrected. Count only funded fractional units
 * beyond those still needed by the other active visits.
 */
async function refundableFractions(tx: Tx, ids: string[], appointmentId: string) {
  if (!ids.length) return new Set<string>();
  const usage = appointmentProductUsage;
  const whole = sql`least(floor(${usage.quantity}), ${usage.deducted})`;
  const returned = sql`coalesce(${stockMovement.quantityDelta}, 0)`;
  const rows = await tx
    .select({ productId: usage.productId })
    .from(usage)
    .leftJoin(
      stockMovement,
      and(
        eq(stockMovement.productId, usage.productId),
        eq(stockMovement.idempotencyKey, sql`'usage-return-' || ${usage.id}::text`),
      ),
    )
    .where(inArray(usage.productId, ids))
    .groupBy(usage.productId)
    .having(sql`
      sum(${usage.deducted} - greatest(${whole}, ${returned})) >
      floor(sum(case when ${usage.reversedAt} is null and ${usage.appointmentId} <> ${appointmentId}
        then mod(${usage.quantity}, 1) else 0 end))
    `);
  return new Set(rows.map((row) => row.productId));
}

/** Gives back what a completed appointment took when its status is corrected. */
export async function restoreAppointmentProducts(tx: Tx, appointmentId: string, now: Date) {
  const records = await tx
    .select()
    .from(appointmentProductUsage)
    .where(
      and(
        eq(appointmentProductUsage.appointmentId, appointmentId),
        isNull(appointmentProductUsage.reversedAt),
      ),
    );
  if (!records.length) return;
  const ids = records.map((record) => record.productId);
  const products = new Map((await lockProducts(tx, ids)).map((row) => [row.id, row]));
  const carries = await readCarries(tx, ids);
  const crossed = records
    .filter((record) => toMilli(record.quantity) % MILLI > (carries.get(record.productId) ?? 0))
    .map((record) => record.productId);
  const refundable = await refundableFractions(tx, crossed, appointmentId);
  const plan = records.flatMap((record) => {
    const product = products.get(record.productId);
    if (!product) return [];
    const quantity = toMilli(record.quantity);
    const whole = Math.min(record.deducted, Math.floor(quantity / MILLI));
    const fraction = refundable.has(record.productId) ? 1 : 0;
    const carry = (carries.get(record.productId) ?? 0) - (quantity % MILLI);
    return [
      {
        record,
        product,
        carry: carry < 0 ? carry + MILLI : carry,
        returned: Math.min(whole + fraction, 999999999 - product.stockOnHand),
      },
    ];
  });
  await saveCarries(
    tx,
    plan.map((row) => ({ productId: row.product.id, carry: row.carry })),
  );
  await tx
    .update(appointmentProductUsage)
    .set({ reversedAt: now })
    .where(
      inArray(
        appointmentProductUsage.id,
        records.map((record) => record.id),
      ),
    );
  const moved = plan.filter((row) => row.returned > 0);
  if (!moved.length) return;
  await changeStock(
    tx,
    moved.map((row) => ({ productId: row.product.id, delta: row.returned })),
  );
  await tx.insert(stockMovement).values(
    moved.map((row) => ({
      productId: row.product.id,
      quantityDelta: row.returned,
      kind: "consume",
      reason: "Appointment usage returned after a status correction",
      unitCostCents: row.product.costCents,
      idempotencyKey: `usage-return-${row.record.id}`,
      requestHash: appointmentId,
    })),
  );
}
