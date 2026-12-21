import {
  CHAIN_MAX_CENTRES,
  CHAIN_TOP_SERVICES,
  type ChainCentre,
  type ChainCentreInput,
  type ChainCentreSummary,
  type ChainCentreUpdate,
  type ChainHello,
  type ChainOverview,
  type ChainOverviewRow,
  type ChainQuery,
  type ChainSignIn,
  chainCentreSummarySchema,
  chainHelloSchema,
  chainSignInTicketSchema,
  type IntegrationScope,
  integrationScopeSchema,
  type PublicChain,
} from "@sob/contracts";
import { chainCentre, chainPayment, chainStockShipment, type Database, user } from "@sob/db";
import { and, asc, count, eq, inArray } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requireRole } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { publicHttpsUrl } from "../../outbound";
import { releaseChainCalendars } from "../calendar-import/service";
import { reportSummary } from "../reports/service";
import { reviewPublicProfile } from "../settings/profile-media";
import { getSalonSettings } from "../settings/service";
import { type Centre, type ChainDeps, callCentre, callLinked, sealKey } from "./remote";

export type { ChainDeps } from "./remote";

/**
 * Centres of the same chain each run their own installation. A centre adds the others with a key
 * holding chain permissions and works with them through their integration API.
 */

/** How this centre introduces itself to a centre holding one of its keys. */
export async function centreHello(db: Database, scopes: IntegrationScope[]): Promise<ChainHello> {
  const [settings, profile] = await Promise.all([getSalonSettings(db), reviewPublicProfile(db)]);
  return {
    version: 1,
    salon: settings.name,
    address: profile.profile?.address || null,
    scopes: scopes.filter((scope) => scope.startsWith("chain:")),
  };
}

/** What this centre shares with the rest of the chain for the given dates. */
export async function centreSummary(db: Database, query: ChainQuery): Promise<ChainCentreSummary> {
  const [summary, settings] = await Promise.all([
    reportSummary(db, { from: query.from, to: query.to }, true),
    getSalonSettings(db),
  ]);
  const overview = summary.businessOverview;
  return {
    salon: settings.name,
    timezone: summary.timezone,
    from: summary.from,
    to: summary.to,
    appointments: summary.totals.appointments,
    byStatus: summary.totals.byStatus,
    revenueCents: summary.totals.revenueCents,
    netCollectedCents: overview?.netCollectedCents ?? 0,
    visitingClients: overview?.visitingClients ?? 0,
    noShowRate: summary.totals.noShowRate,
    occupancyRate: overview?.occupancyRate ?? null,
    lowStockProducts: overview?.lowStockProducts ?? 0,
    topServices: summary.topServices
      .slice(0, CHAIN_TOP_SERVICES)
      .map(({ name, count, revenueCents }) => ({ name, count, revenueCents })),
  };
}

const knownScopes = (scopes: string[]) =>
  scopes.flatMap((scope) => {
    const parsed = integrationScopeSchema.safeParse(scope);
    return parsed.success ? [parsed.data] : [];
  });

export const describeCentre = (row: Centre): ChainCentre => ({
  id: row.id,
  name: row.name,
  url: row.url,
  keyPrefix: row.keyPrefix,
  scopes: knownScopes(row.scopes),
  address: row.address,
  showInBooking: row.showInBooking,
  createdAt: row.createdAt.toISOString(),
  lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
  lastError: row.lastError ?? null,
});

export const linkedCentres = (db: Database) =>
  db.select().from(chainCentre).orderBy(asc(chainCentre.name), asc(chainCentre.id));

export async function listCentres(deps: ChainDeps, principal: Principal) {
  requireRole(principal, "owner");
  return { centres: (await linkedCentres(deps.db)).map(describeCentre) };
}

export async function requireCentre(db: Database, id: string) {
  const [row] = await db.select().from(chainCentre).where(eq(chainCentre.id, id));
  if (!row) throw new DomainError("not_found", "Centre not found");
  return row;
}

/** Adds a centre after checking its address and key with a real call. */
export async function addCentre(deps: ChainDeps, principal: Principal, input: ChainCentreInput) {
  requireRole(principal, "owner");
  const url = publicHttpsUrl(/^https?:\/\//i.test(input.url) ? input.url : `https://${input.url}`);
  if (!url) throw new DomainError("validation_error", "Use the centre's public https address");
  const origin = url.origin;
  if (deps.ownOrigin && origin === new URL(deps.ownOrigin).origin)
    throw new DomainError("validation_error", "This is the address of this centre");
  const [{ total = 0 } = {}] = await deps.db.select({ total: count() }).from(chainCentre);
  if (total >= CHAIN_MAX_CENTRES)
    throw new DomainError("invalid_state", `A chain can link at most ${CHAIN_MAX_CENTRES} centres`);
  const hello = await callCentre(deps, origin, input.apiKey, "hello", chainHelloSchema);
  if ("error" in hello)
    throw new DomainError(
      "validation_error",
      hello.error === "rejected" || hello.error === "not_shared"
        ? "The other centre refused this key; it needs a chain permission"
        : "The other centre did not answer at this address",
    );
  const now = deps.now();
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(chainCentre)
      .values({
        name: input.name,
        url: origin,
        sealedKey: sealKey(deps, input.apiKey),
        keyPrefix: input.apiKey.slice(0, 12),
        scopes: hello.data.scopes,
        address: hello.data.address,
        createdBy: principal.userId,
        lastSeenAt: now,
      })
      .onConflictDoNothing({ target: chainCentre.url })
      .returning();
    if (!row) throw new DomainError("invalid_state", "This centre is already in the chain");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "chain.centre_added",
      entity: "chain_centre",
      entityId: row.id,
      metadata: { url: origin, scopes: hello.data.scopes },
    });
    return describeCentre(row);
  });
}

export async function updateCentre(
  deps: ChainDeps,
  principal: Principal,
  id: string,
  input: ChainCentreUpdate,
) {
  requireRole(principal, "owner");
  const [row] = await deps.db
    .update(chainCentre)
    .set({ showInBooking: input.showInBooking })
    .where(eq(chainCentre.id, id))
    .returning();
  if (!row) throw new DomainError("not_found", "Centre not found");
  return describeCentre(row);
}

export async function removeCentre(deps: ChainDeps, principal: Principal, id: string) {
  requireRole(principal, "owner");
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({ url: chainCentre.url })
      .from(chainCentre)
      .where(eq(chainCentre.id, id))
      .for("update");
    if (!row) throw new DomainError("not_found", "Centre not found");
    const [payment] = await tx
      .select({ id: chainPayment.id })
      .from(chainPayment)
      .where(
        and(
          eq(chainPayment.centreId, id),
          inArray(chainPayment.status, ["pending", "redeemed", "reversing"]),
        ),
      )
      .limit(1);
    if (payment)
      throw new DomainError(
        "invalid_state",
        "This centre still has outstanding or refundable payments",
      );
    const [shipment] = await tx
      .select({ id: chainStockShipment.id })
      .from(chainStockShipment)
      .where(
        and(
          eq(chainStockShipment.centreId, id),
          inArray(chainStockShipment.status, ["pending", "sending", "failed"]),
        ),
      )
      .limit(1);
    if (shipment)
      throw new DomainError("invalid_state", "This centre still has unresolved shipments");
    await releaseChainCalendars(tx, id, deps.now());
    await tx.delete(chainCentre).where(eq(chainCentre.id, id));
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "chain.centre_removed",
      entity: "chain_centre",
      entityId: id,
      metadata: { url: row.url },
    });
  });
}

/** Asks every linked centre what its key allows and where it is; runs hourly and on demand. */
export async function refreshCentres(deps: ChainDeps) {
  const centres = await linkedCentres(deps.db);
  await Promise.all(
    centres.map(async (centre) => {
      const hello = await callLinked(deps, centre, null, "hello", chainHelloSchema);
      await deps.db
        .update(chainCentre)
        .set(
          "error" in hello
            ? { lastError: hello.error === "not_shared" ? "rejected" : hello.error }
            : {
                lastError: null,
                lastSeenAt: deps.now(),
                scopes: hello.data.scopes,
                address: hello.data.address,
              },
        )
        .where(eq(chainCentre.id, centre.id));
    }),
  );
}

/** This centre and every linked one for the same dates, read in parallel. */
export async function chainOverview(
  deps: ChainDeps,
  principal: Principal,
  query: ChainQuery,
): Promise<ChainOverview> {
  requireRole(principal, "owner");
  const dates = { from: query.from, to: query.to };
  const [own, centres] = await Promise.all([centreSummary(deps.db, dates), linkedCentres(deps.db)]);
  const remote = await Promise.all(
    centres.map(async (centre): Promise<ChainOverviewRow> => {
      const fetched = await callLinked(
        deps,
        centre,
        "chain:read",
        "summary",
        chainCentreSummarySchema,
        { query: dates },
      );
      const error = "error" in fetched ? fetched.error : null;
      if (error !== "not_shared")
        await deps.db
          .update(chainCentre)
          .set(error ? { lastError: error } : { lastError: null, lastSeenAt: deps.now() })
          .where(eq(chainCentre.id, centre.id));
      return {
        centreId: centre.id,
        name: centre.name,
        url: centre.url,
        summary: "data" in fetched ? fetched.data : null,
        error,
      };
    }),
  );
  const rows: ChainOverviewRow[] = [
    { centreId: null, name: own.salon, url: null, summary: own, error: null },
    ...remote,
  ];
  const answered = rows.flatMap((row) => (row.summary ? [row.summary] : []));
  const sum = (pick: (summary: ChainCentreSummary) => number) =>
    answered.reduce((total, summary) => total + pick(summary), 0);
  const byStatus = {
    booked: sum((s) => s.byStatus.booked),
    completed: sum((s) => s.byStatus.completed),
    cancelled: sum((s) => s.byStatus.cancelled),
    no_show: sum((s) => s.byStatus.no_show),
  };
  const due = byStatus.completed + byStatus.no_show;
  return {
    ...dates,
    centres: rows,
    totals: {
      centres: answered.length,
      appointments: sum((s) => s.appointments),
      byStatus,
      revenueCents: sum((s) => s.revenueCents),
      netCollectedCents: sum((s) => s.netCollectedCents),
      visitingClients: sum((s) => s.visitingClients),
      noShowRate: due ? byStatus.no_show / due : null,
      lowStockProducts: sum((s) => s.lowStockProducts),
    },
  };
}

/** The other centres the public booking page offers, from what this centre last learned. */
export async function publicChain(db: Database): Promise<PublicChain> {
  const rows = await db
    .select({ name: chainCentre.name, url: chainCentre.url, address: chainCentre.address })
    .from(chainCentre)
    .where(eq(chainCentre.showInBooking, true))
    .orderBy(asc(chainCentre.name), asc(chainCentre.id));
  return {
    centres: rows.map((row) => ({
      name: row.name,
      address: row.address,
      bookingUrl: `${row.url}/book`,
    })),
  };
}

/** Asks a linked centre for a one-time pass that lets this owner into its dashboard. */
export async function signInAt(
  deps: ChainDeps,
  principal: Principal,
  id: string,
): Promise<ChainSignIn> {
  requireRole(principal, "owner");
  const centre = await requireCentre(deps.db, id);
  const [me] = await deps.db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, principal.userId));
  if (!me) throw new DomainError("unauthorized", "Sign in again");
  const pass = await callLinked(deps, centre, "chain:sign-in", "sign-in", chainSignInTicketSchema, {
    method: "POST",
    body: { email: me.email },
  });
  if ("error" in pass) {
    if (pass.code === "not_found")
      throw new DomainError("not_found", "That centre has no owner account with your email");
    if (pass.error === "not_shared")
      throw new DomainError("forbidden", "That centre's key does not allow signing in");
    throw new DomainError("invalid_state", "That centre did not answer");
  }
  return { ticket: pass.data.ticket, enterUrl: `${centre.url}/api/chain/enter` };
}
