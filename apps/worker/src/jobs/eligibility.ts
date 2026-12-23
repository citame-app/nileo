import type { JobStorage } from "./scheduler";

type Sql = JobStorage["sql"];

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
    id text primary key references marketing_campaign(id) on delete cascade)`);
  // An import can contain consent recorded after today's evaluation. Seed once
  // before installing the trigger, so subsequent cold starts stay asleep.
  sql.exec(`insert or ignore into _nileo_campaign_check(id)
    select id from marketing_campaign where status='active' and evaluated_at is not null
      and trigger in ('birthday','annual') and not exists(
        select 1 from sqlite_master where type='trigger' and name='_nileo_campaign_evaluated')`);
  sql.exec(`create trigger if not exists _nileo_campaign_evaluated after update of evaluated_at on marketing_campaign
    begin delete from _nileo_campaign_check where id=new.id; end`);
  const visitFilter = `(json_extract(audience,'$.noFutureAppointments')=1
    or json_extract(audience,'$.inactiveDays') is not null or json_extract(audience,'$.filter') is not null)`;
  const serviceFilter = "json_extract(audience,'$.filter.serviceId') is not null";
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
    zone: ["update of timezone on salon_settings"],
    campaign: [
      "update of status,audience,channel,scheduled_for on marketing_campaign",
      "id=new.id",
    ],
    visit: ["insert on appointment", visitFilter],
    visit_change: [
      "update of status,deleted_at,client_id,staff_id,visit_group_id,starts_at,ends_at on appointment",
      visitFilter,
    ],
    visit_remove: ["delete on appointment", visitFilter],
    service: ["insert on appointment_service", serviceFilter],
    service_change: ["update of service_id,appointment_id on appointment_service", serviceFilter],
    service_remove: ["delete on appointment_service", serviceFilter],
  })) {
    sql.exec(`create trigger if not exists _nileo_campaign_${name} after ${change}
      begin insert into _nileo_campaign_check(id)
        select id from marketing_campaign where status='active' and evaluated_at is not null
          ${filter ? "and " + filter : ""}
        on conflict(id) do nothing; end`);
  }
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
