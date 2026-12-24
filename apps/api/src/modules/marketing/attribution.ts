import type { CampaignAttribution, MarketingOverview } from "@sob/contracts";
import type { Database } from "@sob/db";
import { type SQL, sql } from "drizzle-orm";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import {
  externallyCollectedMovement,
  netMovement,
  recordedCheckoutMovements,
} from "../commerce/report-movements";
import { campaignRow } from "./service";

type Row = {
  campaign_id: string;
  sent: number;
  clients: number;
  appointments: number;
  net_cents: string | number | null;
  last_sent_at: Date | null;
};

/**
 * Last-touch attribution, like Booksy's: each appointment created (and not cancelled) by a
 * recipient within `days` after a sent delivery belongs to the latest such delivery. Its net
 * collection is what the salon recorded for that appointment, minus refunds, without stored
 * value (gift cards, passes), as in the promotion collections report.
 */
async function attributionRows(db: Database, days: number, campaigns: SQL): Promise<Row[]> {
  const rows = await db.execute<Row>(sql`
    with sent as (
      select d.campaign_id, d.client_id, d.sent_at from marketing_delivery d
      join marketing_campaign mc on mc.id = d.campaign_id
      where d.status = 'sent' and d.sent_at is not null and mc.purpose = 'campaign' and ${campaigns}
    ), touched as (
      select distinct on (a.id) a.id as appointment_id, s.campaign_id, client_root_id(a.client_id) as client_id
      from marketing_delivery s
      join marketing_campaign mc on mc.id = s.campaign_id and mc.purpose = 'campaign'
      join appointment a on a.client_id in (select client_identity_ids(s.client_id))
        and a.created_at > s.sent_at and a.created_at <= s.sent_at + make_interval(days => ${days})
        and a.deleted_at is null and a.status <> 'cancelled'
      where s.status = 'sent' and s.sent_at is not null
      order by a.id, s.sent_at desc, s.id desc
    ), money as (
      select c.appointment_id, ${netMovement} as cents
      from (${recordedCheckoutMovements("-infinity", "infinity", sql`and c.appointment_id in (select appointment_id from touched)`)}) movements
      join checkout c on c.id = movements.checkout_id
      where ${externallyCollectedMovement}
      group by c.appointment_id
    ), delivered as (
      select campaign_id, count(*)::int as sent, max(sent_at) as last_sent_at from sent group by 1
    ), won as (
      select t.campaign_id, count(distinct t.client_id)::int as clients,
        count(*)::int as appointments, coalesce(sum(m.cents), 0)::bigint as net_cents
      from touched t left join money m on m.appointment_id = t.appointment_id
      group by 1
    )
    select d.campaign_id, d.sent, d.last_sent_at, coalesce(w.clients, 0) as clients,
      coalesce(w.appointments, 0) as appointments, coalesce(w.net_cents, 0) as net_cents
    from delivered d left join won w on w.campaign_id = d.campaign_id
  `);
  return [...rows] as Row[];
}

const view = (row: Row | undefined, campaignId: string, days: number): CampaignAttribution => ({
  campaignId,
  days,
  sent: Number(row?.sent ?? 0),
  clients: Number(row?.clients ?? 0),
  appointments: Number(row?.appointments ?? 0),
  netCents: Number(row?.net_cents ?? 0),
});

export async function campaignAttribution(
  db: Database,
  id: string,
  days: number,
  p: Principal,
): Promise<CampaignAttribution> {
  requirePermission(p, "editCatalog");
  await campaignRow(db, id);
  const [row] = await attributionRows(db, days, sql`d.campaign_id = ${id}::uuid`);
  return view(row, id, days);
}

export async function marketingOverview(
  db: Database,
  days: number,
  p: Principal,
): Promise<MarketingOverview> {
  requirePermission(p, "editCatalog");
  const rows = await attributionRows(db, days, sql`true`);
  const campaigns = await db.execute<{
    id: string;
    name: string;
    status: MarketingOverview["campaigns"][number]["status"];
    trigger: MarketingOverview["campaigns"][number]["trigger"];
  }>(sql`select id, name, status, trigger from marketing_campaign where purpose = 'campaign'
    order by created_at desc, id desc`);
  const byId = new Map(rows.map((row) => [row.campaign_id, row]));
  const listed = campaigns
    .filter((campaign) => byId.has(campaign.id))
    .map((campaign) => {
      const row = byId.get(campaign.id);
      return {
        ...view(row, campaign.id, days),
        name: campaign.name,
        status: campaign.status,
        trigger: campaign.trigger,
        lastSentAt: row?.last_sent_at ? new Date(row.last_sent_at).toISOString() : null,
      };
    })
    .sort((a, b) => (b.lastSentAt ?? "").localeCompare(a.lastSentAt ?? ""));
  return {
    days,
    totals: {
      campaigns: campaigns.length,
      active: campaigns.filter((row) => row.status === "active" || row.status === "scheduled")
        .length,
      sent: listed.reduce((sum, row) => sum + row.sent, 0),
      appointments: listed.reduce((sum, row) => sum + row.appointments, 0),
      netCents: listed.reduce((sum, row) => sum + row.netCents, 0),
    },
    campaigns: listed.slice(0, 50),
  };
}
