import {
  appointment,
  bookingProtection,
  checkoutPayment,
  cloudVisit,
  type Database,
} from "@sob/db";
import { and, count, eq } from "drizzle-orm";
import { DomainError } from "../errors";
import { saleRow, startPaymentInTransaction } from "../modules/commerce/service";
import { AddonGateway } from "../payments/addon";
import { RedsysGateway } from "../payments/redsys";
import { StripeGateway } from "../payments/stripe";
import type { PaymentGateway } from "../payments/types";
import type { IntegrationContext } from "./service";

type CloudGateway = StripeGateway | AddonGateway | RedsysGateway;
export function supportsCloudDeposit(gateway?: PaymentGateway | null): gateway is CloudGateway {
  return (
    (gateway instanceof StripeGateway && gateway.supportsEmbedded) ||
    gateway instanceof RedsysGateway ||
    gateway instanceof AddonGateway
  );
}

export async function cloudPaymentOrder(db: Database, order: string) {
  const [visit] = await db
    .select({ id: cloudVisit.appointmentId })
    .from(checkoutPayment)
    .innerJoin(bookingProtection, eq(bookingProtection.checkoutId, checkoutPayment.checkoutId))
    .innerJoin(cloudVisit, eq(cloudVisit.appointmentId, bookingProtection.appointmentId))
    .where(and(eq(checkoutPayment.bankOrder, order), eq(checkoutPayment.provider, "addon")));
  return !!visit;
}

export async function startCloudDeposit(
  { db, key, now }: IntegrationContext,
  input: { id: string; subject: string; version: number },
  gateway?: PaymentGateway | null,
) {
  if (!key.cloud || !supportsCloudDeposit(gateway))
    throw new DomainError("payment_unavailable", "Cloud deposits unavailable");
  const { id } = input;
  const hosted = await db.transaction(async (tx) => {
    const [data] = await tx
      .select({ receipt: bookingProtection.checkoutId, clientId: appointment.clientId })
      .from(cloudVisit)
      .innerJoin(appointment, eq(appointment.id, cloudVisit.appointmentId))
      .innerJoin(bookingProtection, eq(bookingProtection.appointmentId, appointment.id))
      .where(and(eq(cloudVisit.appointmentId, id), eq(cloudVisit.subject, input.subject)));
    if (!data) throw new DomainError("not_found", "Missing receipt");
    const principal = {
      role: "client" as const,
      userId: key.createdBy,
      clientId: data.clientId,
      staffId: null,
      email: "",
      name: "Cítame Cloud",
    };
    const sale = await saleRow(tx, data.receipt, principal, true);
    const [row] = await tx
      .select({ hold: bookingProtection, booking: appointment })
      .from(bookingProtection)
      .innerJoin(appointment, eq(appointment.id, bookingProtection.appointmentId))
      .where(eq(bookingProtection.appointmentId, id));
    if (
      !row ||
      row.booking.deletedAt ||
      row.booking.status !== "booked" ||
      row.booking.version !== input.version ||
      row.hold.state !== "pending" ||
      row.hold.expiresAt <= now ||
      sale.appointmentId !== id
    )
      throw new DomainError("invalid_state", "Deposit expired or booking changed");
    // A provider decline ends that order. Reopening an unresolved session always
    // resumes the same order while the receipt lock serializes concurrent clicks.
    const [prior] = await tx
      .select({ failed: count() })
      .from(checkoutPayment)
      .where(
        and(
          eq(checkoutPayment.checkoutId, sale.id),
          eq(checkoutPayment.method, "online_card"),
          eq(checkoutPayment.status, "failed"),
        ),
      );
    const idempotencyKey = prior?.failed ? id + "-" + prior.failed : id;
    const result = await startPaymentInTransaction(
      tx,
      sale,
      { method: "online_card", amountCents: row.hold.depositCents, idempotencyKey },
      principal,
      { now, gateway },
    );
    if (!result.hosted) throw new DomainError("invalid_state", "Payment not available");
    return result.hosted;
  });
  if (gateway instanceof StripeGateway)
    return { provider: "stripe", ...(await gateway.embedded(hosted)) };
  const form =
    gateway instanceof RedsysGateway ? gateway.form(hosted, true) : await gateway.checkout(hosted);
  return { provider: gateway.provider, form };
}
