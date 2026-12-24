import {
  CHAIN_CLIENT_MATCHES,
  type ChainClient,
  type ChainClientImport,
  type ChainClientLookup,
  type ChainClientSearch,
  chainClientMatchesSchema,
  chainClientSchema,
} from "@sob/contracts";
import { chainCentre, clientProfile, type Database } from "@sob/db";
import { and, asc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { authorizeClientAccess } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { normalizePhone, phoneDigits } from "../../integrations/phone";
import { createClient } from "../clients/admin";
import { getLoyaltyPolicy, rewardBalance } from "../rewards/accounts";
import { getSalonSettings } from "../settings/service";
import { type ChainDeps, callLinked } from "./remote";

/**
 * Clients shared across the chain. Each centre keeps its own record; a centre holding another's
 * key with "chain:clients" can find a client there by phone or email, see their visits and
 * balances, and copy their contact details. Care notes, photos and health data never leave.
 */

const storedDigits = sql<string>`regexp_replace(coalesce(${clientProfile.phone}, ''), '[^0-9]', '', 'g')`;

function phoneMatch(raw: string): SQL | undefined {
  try {
    return inArray(storedDigits, phoneDigits(normalizePhone(raw)));
  } catch {
    return undefined;
  }
}

type Row = typeof clientProfile.$inferSelect;

async function describe(db: Database, row: Row, now: Date): Promise<ChainClient> {
  const { timezone } = await getSalonSettings(db);
  const identities = sql`(select client_identity_ids(${row.id}::uuid))`;
  const [stats] = await db.execute<{ visits: number; last_visit: string | null }>(sql`
    select count(*)::int as visits,
      max((a.starts_at at time zone ${timezone})::date)::text as last_visit
    from appointment a
    where a.client_id in ${identities} and a.status = 'completed' and a.deleted_at is null`);
  const history = await db.execute<{ day: string; services: string[]; staff: string }>(sql`
    select (a.starts_at at time zone ${timezone})::date::text as day,
      coalesce(array_agg(s.name order by s.position) filter (where s.name is not null), '{}') as services,
      st.display_name as staff
    from appointment a
    join staff_profile st on st.id = a.staff_id
    left join appointment_service s on s.appointment_id = a.id
    where a.client_id in ${identities} and a.status = 'completed' and a.deleted_at is null
    group by a.id, st.display_name
    order by a.starts_at desc
    limit 10`);
  const upcoming = await db.execute<{ starts_at: Date | string; services: string[] }>(sql`
    select a.starts_at,
      coalesce(array_agg(s.name order by s.position) filter (where s.name is not null), '{}') as services
    from appointment a
    left join appointment_service s on s.appointment_id = a.id
    where a.client_id in ${identities} and a.status = 'booked' and a.deleted_at is null
      and a.starts_at > ${now.toISOString()}::timestamptz
    group by a.id
    order by a.starts_at
    limit 5`);
  const passes = await db.execute<{
    id: string;
    name: string;
    available: number;
    ends_at: Date | string | null;
  }>(sql`
    select p.id, c.name, count(u.id)::int as available, max(p.ends_at) as ends_at
    from pass_contract c
    join pass_period p on p.contract_id = c.id and p.status = 'active'
      and (p.ends_at is null or p.ends_at > ${now.toISOString()}::timestamptz)
    left join pass_unit u on u.period_id = p.id and u.status = 'available'
    where c.client_id in ${identities} and c.status = 'active'
    group by p.id, c.name
    order by c.name, p.id
    limit 20`);
  const [points, policy] = await Promise.all([
    rewardBalance(db, row.id, now).catch(() => ({ availablePoints: 0 })),
    getLoyaltyPolicy(db),
  ]);
  const iso = (value: Date | string | null) =>
    value === null ? null : new Date(value).toISOString();
  return {
    ref: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email,
    birthday: row.contactDetails.birthday ?? null,
    visits: stats?.visits ?? 0,
    lastVisit: stats?.last_visit ?? null,
    upcoming: [...upcoming].map((item) => ({
      startsAt: iso(item.starts_at) ?? "",
      services: item.services,
    })),
    history: [...history].map((item) => ({
      date: item.day,
      services: item.services,
      staff: item.staff,
    })),
    passes: [...passes].map((item) => ({
      ref: item.id,
      name: item.name,
      availableUses: item.available,
      endsAt: iso(item.ends_at),
    })),
    points: points.availablePoints,
    ...(policy.enabled
      ? { pointsValueCents: Math.max(0, points.availablePoints) * policy.redeemValueCents }
      : {}),
  };
}

const live = and(isNull(clientProfile.deletedAt), isNull(clientProfile.mergedIntoId));

/** This centre's clients with that phone or email, for another centre of the chain. */
export async function lookupClients(
  db: Database,
  query: ChainClientLookup,
  keyId: string,
  now: Date,
) {
  const phone = query.phone ? phoneMatch(query.phone) : undefined;
  const email = query.email
    ? sql`lower(${clientProfile.email}) = ${query.email.trim().toLowerCase()}`
    : undefined;
  const matches = [phone, email].filter((item): item is SQL => Boolean(item));
  if (!matches.length) return { clients: [] };
  const rows = await db
    .select()
    .from(clientProfile)
    .where(and(live, or(...matches)))
    .orderBy(asc(clientProfile.createdAt), asc(clientProfile.id))
    .limit(CHAIN_CLIENT_MATCHES);
  await recordAudit(db, {
    actorUserId: null,
    action: "chain.client_lookup",
    entity: "integration_api_key",
    entityId: keyId,
    metadata: { matches: rows.length },
  });
  return { clients: await Promise.all(rows.map((row) => describe(db, row, now))) };
}

export async function clientByRef(db: Database, ref: string, keyId: string, now: Date) {
  const [row] = await db
    .select()
    .from(clientProfile)
    .where(and(live, eq(clientProfile.id, ref)));
  if (!row) throw new DomainError("not_found", "Client not found");
  await recordAudit(db, {
    actorUserId: null,
    action: "chain.client_read",
    entity: "client",
    entityId: row.id,
    metadata: { apiKeyId: keyId },
  });
  return describe(db, row, now);
}

/* Asking centre ------------------------------------------------------------------------------ */

async function clientCentres(db: Database) {
  return (
    await db.select().from(chainCentre).orderBy(asc(chainCentre.name), asc(chainCentre.id))
  ).filter((centre) => centre.scopes.includes("chain:clients"));
}

/** The centres whose clients this one may look up; empty outside a chain. */
export async function listClientCentres(db: Database, principal: Principal) {
  authorizeClientAccess(principal);
  return {
    centres: (await clientCentres(db)).map((centre) => ({ id: centre.id, name: centre.name })),
  };
}

export async function searchChainClients(
  deps: ChainDeps,
  principal: Principal,
  query: ChainClientLookup,
): Promise<ChainClientSearch> {
  authorizeClientAccess(principal);
  const centres = await clientCentres(deps.db);
  const results = await Promise.all(
    centres.map(async (centre) => {
      const found = await callLinked(
        deps,
        centre,
        "chain:clients",
        "clients/lookup",
        chainClientMatchesSchema,
        { method: "POST", body: query },
      );
      return {
        centreId: centre.id,
        centreName: centre.name,
        clients: "data" in found ? found.data.clients : [],
        error: "error" in found ? found.error : null,
      };
    }),
  );
  await recordAudit(deps.db, {
    actorUserId: principal.userId,
    action: "chain.client_search",
    entity: "chain_centre",
    metadata: { centres: centres.length },
  });
  return { centres: results };
}

/** Creates a local client from another centre's record: contact details only. */
export async function importChainClient(
  deps: ChainDeps,
  principal: Principal,
  input: ChainClientImport,
) {
  authorizeClientAccess(principal);
  const [centre] = await deps.db
    .select()
    .from(chainCentre)
    .where(eq(chainCentre.id, input.centreId));
  if (!centre) throw new DomainError("not_found", "Centre not found");
  const found = await callLinked(
    deps,
    centre,
    "chain:clients",
    `clients/${input.ref}`,
    chainClientSchema,
  );
  if ("error" in found)
    throw new DomainError(
      found.code === "not_found" ? "not_found" : "invalid_state",
      found.code === "not_found" ? "Client not found" : "That centre did not answer",
    );
  const client = found.data;
  return createClient(
    deps.db,
    {
      id: input.id,
      name: client.name.slice(0, 120),
      phone: client.phone,
      email: client.email,
      ...(client.birthday ? { contactDetails: { birthday: client.birthday } } : {}),
      notes: null,
    },
    principal,
  );
}
