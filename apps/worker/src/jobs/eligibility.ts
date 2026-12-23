import type { JobStorage } from "./scheduler";

type Sql = JobStorage["sql"];

export const visitTrigger = "c.trigger in ('first_visit','inactive')";
export const visitDelayMinutes = `max(case when ${visitTrigger} then c.delay_minutes else 0 end,
  coalesce(json_extract(c.audience,'$.inactiveDays'),0)*1440)`;
export const evaluatedBefore = (minutes: string) =>
  `strftime('%Y-%m-%dT%H:%M:%S',substr(c.evaluated_at,1,19),
    '-'||(${minutes})||' minutes')||substr(c.evaluated_at,20)`;

// Keep eligibility rules in the API. Durable signals only tell the alarm when to
// recheck open offers or already evaluated campaigns after a committed change.
export function watchEligibility(sql: Sql) {
  const offered = "exists(select 1 from waitlist_offer where state='offered')";
  sql.exec(`create table if not exists _nileo_offer_check(
    id integer primary key, revision integer not null, pending integer not null)`);
  sql.exec(`insert or ignore into _nileo_offer_check values(1,1,${offered})`);
  for (const [name, change] of Object.entries({
    client: "update of deleted_at,merged_into_id,booking_access on client_profile",
    staff: "update of active,deleted_at on staff_profile",
    service: "update of active,deleted_at,catalog_kind,parent_service_id,currency on service",
    remove_service: "delete on service",
    assignment: "update of service_id,staff_id,deleted_at on service_staff",
    remove_assignment: "delete on service_staff",
    addon: "update of service_id,addon_id on service_addon",
    remove_addon: "delete on service_addon",
  })) {
    sql.exec(`create trigger if not exists _nileo_offer_${name} after ${change} when ${offered}
      begin update _nileo_offer_check set revision=revision+1,pending=1 where id=1; end`);
  }

  sql.exec(`create table if not exists _nileo_campaign_check(
    id text primary key references marketing_campaign(id) on delete cascade,
    pending integer not null default 1)`);
  const [installed] = sql
    .exec("select 1 from sqlite_master where type='trigger' and name='_nileo_campaign_inserted'")
    .toArray();
  if (installed) return;
  const columns = sql.exec("pragma table_info(_nileo_campaign_check)").toArray();
  if (!columns.some((column) => column.name === "pending"))
    sql.exec("alter table _nileo_campaign_check add column pending integer not null default 1");
  const visitFilter = `(json_extract(audience,'$.noFutureAppointments')=1
    or json_extract(audience,'$.inactiveDays') is not null or json_extract(audience,'$.filter') is not null)`;
  const completed = (row: "new" | "old") =>
    `(${visitTrigger} and ${row}.status='completed' and ${row}.deleted_at is null
      and ${row}.ends_at<=${evaluatedBefore(visitDelayMinutes)})`;
  const serviceFilter = "json_extract(audience,'$.filter.serviceId') is not null";
  const giftFilter = "json_extract(audience,'$.filter.segment')='gift_card'";
  const passFilter = "json_extract(audience,'$.filter.segment')='pass'";
  for (const [name, [change, filter]] of Object.entries({
    consent: ["insert on marketing_consent"],
    consent_change: ["update of enabled,client_id,channel on marketing_consent"],
    consent_remove: ["delete on marketing_consent"],
    client: [
      "update of email,phone,tags,contact_details,deleted_at,merged_into_id on client_profile",
    ],
    name: [
      "update of name on client_profile",
      "json_extract(audience,'$.filter.search') is not null",
    ],
    access: [
      "update of booking_access on client_profile",
      "json_extract(audience,'$.filter.segment')='blocked'",
    ],
    gift: ["insert on gift_card", giftFilter],
    gift_change: [
      "update of buyer_client_id,status,balance_cents,expires_at on gift_card",
      giftFilter,
    ],
    gift_remove: ["delete on gift_card", giftFilter],
    contract: ["insert on pass_contract", passFilter],
    contract_change: ["update of client_id,status on pass_contract", passFilter],
    contract_remove: ["delete on pass_contract", passFilter],
    period: ["insert on pass_period", passFilter],
    period_change: ["update of contract_id,status,ends_at on pass_period", passFilter],
    period_remove: ["delete on pass_period", passFilter],
    zone: ["update of timezone on salon_settings"],
    campaign: [
      `update of status,audience,channel,scheduled_for,activated_at,trigger,delay_minutes,
        birthday_lead_days,annual_rule,send_window on marketing_campaign`,
      "id=new.id",
    ],
    visit: ["insert on appointment", `${visitFilter} or ${completed("new")}`],
    visit_change: [
      "update of status,deleted_at,client_id,staff_id,visit_group_id,starts_at,ends_at on appointment",
      `${visitFilter} or ${completed("new")} or ${completed("old")}`,
    ],
    visit_remove: ["delete on appointment", `${visitFilter} or ${completed("old")}`],
    service: ["insert on appointment_service", serviceFilter],
    service_change: ["update of service_id,appointment_id on appointment_service", serviceFilter],
    service_remove: ["delete on appointment_service", serviceFilter],
  })) {
    sql.exec(`drop trigger if exists _nileo_campaign_${name}`);
    sql.exec(`create trigger _nileo_campaign_${name} after ${change}
      begin insert into _nileo_campaign_check(id)
        select id from marketing_campaign c where status='active' and evaluated_at is not null
          ${filter ? `and (${filter})` : ""}
        on conflict(id) do update set pending=1 where pending=0; end`);
  }
  sql.exec("drop trigger if exists _nileo_campaign_evaluated");
  sql.exec("drop trigger if exists _nileo_campaign_evaluated_v2");
  sql.exec(`create trigger _nileo_campaign_evaluated after update of evaluated_at on marketing_campaign
    begin insert into _nileo_campaign_check(id,pending) values(new.id,0)
      on conflict(id) do update set pending=0; end`);
  // Install last so an interrupted upgrade is safe to repeat.
  sql.exec(`create trigger _nileo_campaign_inserted after insert on marketing_campaign
    when new.evaluated_at is not null
    begin insert into _nileo_campaign_check(id,pending) values(new.id,0); end`);
}

export function syncCampaignChannels(sql: Sql, channels: { email: boolean; sms: boolean }) {
  const email = Number(channels.email);
  const sms = Number(channels.sms);
  sql.exec(`create table if not exists _nileo_campaign_channels(
    id integer primary key, email integer not null, sms integer not null)`);
  const [previous] = sql
    .exec("select email,sms from _nileo_campaign_channels where id=1")
    .toArray();
  if (previous?.email === email && previous.sms === sms) return;

  // Save the flags last so an interrupted restart repeats the pending checks.
  sql.exec(
    `update _nileo_campaign_check set pending=1 where pending=0 and id in (
      select id from marketing_campaign where status='active' and evaluated_at is not null
        and channel in ('optimized',?,?))`,
    previous?.email === email ? null : "email",
    previous?.sms === sms ? null : "sms",
  );
  sql.exec("insert or replace into _nileo_campaign_channels values(1,?,?)", email, sms);
}

export function finishOfferCheck(sql: Sql, key: string, released: number) {
  // A concurrent edit advances the revision. Leave it pending for the next alarm.
  if (!key.startsWith("offers:")) return;
  const full = Number(released === 100);
  sql.exec(
    `update _nileo_offer_check set revision=revision+?,pending=?
    where id=1 and revision=?`,
    full,
    full,
    Number(key.slice(7)),
  );
}
