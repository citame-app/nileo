import { createHash, randomBytes } from "node:crypto";
import { chainSignInTicketSchema } from "@sob/contracts";
import { user } from "@sob/db";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { temporaryState } from "../../auth/secondary-storage";
import type { AppDeps } from "../../app";
import { recordAudit } from "../../audit";
import { DomainError } from "../../errors";

/**
 * Single sign-on between the centres of a chain. A centre holding this centre's key with the
 * "chain:sign-in" permission asks for a one-time pass for an owner, matched by email. The browser
 * posts the pass here within a minute and gets a session of that owner.
 */
const TICKET_SECONDS = 60;

type Deps = Pick<AppDeps, "db" | "valkey" | "config">;

const ticketKey = (ticket: string) =>
  `:chain-enter:${createHash("sha256").update(ticket).digest("hex")}`;

async function ownerByEmail(deps: Deps, email: string) {
  const [row] = await deps.db
    .select({ id: user.id, emailVerified: user.emailVerified })
    .from(user)
    .where(and(eq(user.email, email.trim().toLowerCase()), eq(user.role, "owner")));
  return row?.emailVerified ? row : null;
}

export async function issueSignInTicket(deps: Deps, email: string, keyId: string) {
  const owner = await ownerByEmail(deps, email);
  if (!owner) throw new DomainError("not_found", "No owner account with this email in this centre");
  const ticket = randomBytes(32).toString("base64url");
  await temporaryState(deps.valkey, deps.config.valkeyKeyPrefix).set(
    ticketKey(ticket),
    owner.id,
    TICKET_SECONDS,
  );
  await recordAudit(deps.db, {
    actorUserId: null,
    action: "chain.sign_in_issued",
    entity: "user",
    entityId: owner.id,
    metadata: { apiKeyId: keyId },
  });
  return { ticket };
}

/** Mounted at `/chain`: where the browser arrives from another centre of the chain. */
export function chainEnterRoutes(
  deps: Deps,
  browserSession: (userId: string) => Promise<Response>,
) {
  return new Hono().post("/enter", async (c) => {
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    const body = await c.req.formData().catch(() => null);
    const ticket = chainSignInTicketSchema.shape.ticket.safeParse(body?.get("ticket"));
    if (!ticket.success) return c.redirect("/sign-in", 303);
    const userId = await temporaryState(deps.valkey, deps.config.valkeyKeyPrefix).getAndDelete(
      ticketKey(ticket.data),
    );
    if (typeof userId !== "string") return c.redirect("/sign-in", 303);
    const [owner] = await deps.db
      .select({ id: user.id })
      .from(user)
      .where(and(eq(user.id, userId), eq(user.role, "owner")));
    if (!owner) return c.redirect("/sign-in", 303);
    const response = await browserSession(owner.id);
    if (!response.ok) return c.redirect("/sign-in", 303);
    for (const cookie of response.headers.getSetCookie())
      c.header("Set-Cookie", cookie, { append: true });
    await recordAudit(deps.db, {
      actorUserId: owner.id,
      action: "chain.sign_in",
      entity: "user",
      entityId: owner.id,
    });
    return c.redirect("/admin", 303);
  });
}
