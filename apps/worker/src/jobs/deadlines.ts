import { CLIENT_LAPSED_DAYS_DEFAULT } from "@sob/contracts";
import { clientIdentities } from "../database/clients";
import { document } from "../database/document";
import { evaluatedBefore, visitDelayMinutes, visitTrigger, watchEligibility } from "./eligibility";
import type { Deadline, JobStorage } from "./scheduler";

const HOUR = 3_600_000;
const MINUTE = 60_000;
// Alarms have millisecond resolution. SQLite rounds ISO microseconds to the nearest
// millisecond, which can wake a queue before its inclusive SQL boundary.
const floorMillis = (column: string) => `round(unixepoch(substr(${column},1,23), 'subsec')*1000)`;
export const millis = (column: string) =>
  `case when typeof(${column})='text' then ${floorMillis(column)}
    + (length(${column})=27 and substr(${column},24,3)<>'000') else ${column} end`;

// The API checks consent again inside the claim. Filtering here keeps ineligible visits
// asleep and lets the next batch advance even when many appointments share one deadline.
const reviewDeadline = clientIdentities(`
  select a.id, a.version, ${millis("a.ends_at")} + s.review_request_delay_hours*3600000 as due
  from salon_settings s join appointment a on a.ends_at>=s.review_requests_since
  join client_profile original on original.id=a.client_id and original.deleted_at is null
  join client_profile p on p.id=client_root_id(original.id) and p.deleted_at is null
  join "user" u on u.id=p.user_id and u.role='client' and u.email_verified
  join marketing_consent c on c.client_id=p.id and c.channel='email' and c.enabled
  where s.review_request_delay_hours>0 and a.status='completed' and a.deleted_at is null
    and lower(trim(u.email))=lower(trim(p.email))
    and not exists(select 1 from marketing_consent denied where denied.channel='email'
      and not denied.enabled and denied.client_id in (select client_identity_ids(p.id)))
    and not exists(select 1 from review r where r.appointment_id=a.id)
    and not exists(select 1 from marketing_delivery m where m.review_appointment_id=a.id)`);

type DueRow = { id: string | number; due: number | string; version?: number | string };
function instant(date: string | number, strict = false) {
  const time = typeof date === "number" ? date : Date.parse(date);
  const fractional = typeof date === "string" && date.length === 27 && date.slice(23, 26) !== "000";
  return strict || fractional ? time + 1 : time;
}
const event = (id: string | number, at: number, version: string | number = 0): Deadline => ({
  key: JSON.stringify([id, at, version]),
  at,
});

function first(...deadlines: (Deadline | null)[]) {
  return deadlines.filter((d) => d !== null).sort((a, b) => a.at - b.at)[0] ?? null;
}

export function salonZone(sql: JobStorage["sql"]) {
  return (
    sql.exec<{ timezone: string }>("select timezone from salon_settings limit 1").toArray()[0]
      ?.timezone ?? "Europe/Madrid"
  );
}

export function salonDeadlines(
  sql: JobStorage["sql"],
  policy: { warningDays: number; invoiceLimit: number; hookRetentionDays: number },
) {
  watchEligibility(sql);
  sql.exec(`create index if not exists _nileo_loyalty_due on loyalty_lot(expires_at,id)
    where remaining_points>0 and expires_at is not null`);
  sql.exec(`create index if not exists _nileo_hook_cleanup on payment_hook_delivery(created_at,id)
    where next_attempt_at is null`);
  sql.exec(`create index if not exists _nileo_booked_ends on appointment(ends_at)
    where status='booked' and deleted_at is null`);
  sql.exec(`create index if not exists _nileo_visit_starts on appointment(starts_at,status)
    where deleted_at is null`);
  sql.exec(`create index if not exists _nileo_fiscal_pause on fiscal_delivery(next_attempt)
    where finished_at is not null`);

  function one(query: string, ...args: (number | string | null)[]) {
    return sql
      .exec<DueRow>(`select * from (${query}) order by due, id limit 1`, ...args)
      .toArray()[0];
  }
  function next(query: string, ...args: (number | string | null)[]) {
    const row = one(query, ...args);
    return row && row.due !== null ? event(row.id, instant(row.due), row.version) : null;
  }

  function localDate(row: DueRow | undefined, daysBefore = 0) {
    if (!row) return null;
    const at =
      row.due === 0
        ? 0
        : Temporal.PlainDate.from(String(row.due))
            .subtract({ days: daysBefore })
            .toZonedDateTime(salonZone(sql)).epochMilliseconds;
    return event(row.id, at, row.version);
  }

  function queue(table: "reminder" | "account_email_outbox" | "marketing_delivery" | "push_job") {
    const due =
      table === "account_email_outbox" ? "min(scheduled_for, expires_at)" : "scheduled_for";
    const filter =
      table === "marketing_delivery"
        ? "and exists(select 1 from marketing_campaign c where c.id=campaign_id and c.status in ('scheduled','active'))"
        : "";
    const revision = table === "marketing_delivery" ? "status" : "attempts";
    // SQLite needs the exact partial-index predicate to skip historical deliveries.
    const active = "status in ('pending','processing')";
    const pending = next(`select id, ${due} as due, ${revision} as version from ${table}
      where ${active} and status='pending' ${filter}`);
    const claimed = one(`select id, locked_until as due, ${revision} as version from ${table}
      where ${active} and status='processing' and locked_until is not null`);
    // The API reclaims only where locked_until is strictly earlier than the current time.
    return first(
      pending,
      claimed ? event(claimed.id, instant(claimed.due, true), claimed.version) : null,
    );
  }

  const evaluatedCampaign = "c.status='active' and c.evaluated_at>=c.scheduled_for";
  const calendarTrigger = "c.trigger in ('birthday','annual')";
  const segment = "json_extract(c.audience,'$.filter.segment')";
  const lapsedMinutes = `coalesce(json_extract(c.audience,'$.filter.lapsedDays'),${CLIENT_LAPSED_DAYS_DEFAULT})*1440`;
  const visitCutoff = evaluatedBefore(visitDelayMinutes);
  const dueVisit = `(${visitTrigger} and exists(
    select 1 from appointment a where a.status='completed' and a.deleted_at is null
      and a.ends_at<=${visitCutoff}))`;
  // Only the first crossing of each indexed time range can change the next alarm.
  function crossing(
    campaign: string,
    appointment: string,
    column: "starts_at" | "ends_at",
    due: string,
  ) {
    return `select c.id,c.version,max(${millis("c.evaluated_at")}+60000,${due}) as due
      from marketing_campaign c cross join appointment a
      where ${evaluatedCampaign} and (${campaign}) and a.id=(
        select id from appointment where deleted_at is null and ${appointment}
        order by ${column} limit 1)`;
  }
  const crossings = [
    crossing(
      `${visitTrigger} or json_extract(c.audience,'$.inactiveDays') is not null`,
      `status='completed' and ends_at>${visitCutoff}`,
      "ends_at",
      `${millis("a.ends_at")}+${visitDelayMinutes}*60000`,
    ),
    crossing(
      "json_extract(c.audience,'$.noFutureAppointments')=1",
      "status='booked' and ends_at>c.evaluated_at",
      "ends_at",
      millis("a.ends_at"),
    ),
    // A visit exactly on the lapsed cutoff still excludes the client.
    crossing(
      `${segment}='lapsed'`,
      `status<>'cancelled' and starts_at>=${evaluatedBefore(lapsedMinutes)}`,
      "starts_at",
      `${floorMillis("a.starts_at")}+${lapsedMinutes}*60000+1`,
    ),
    crossing(
      `${segment}='loyal'`,
      "status='completed' and starts_at>c.evaluated_at",
      "starts_at",
      millis("a.starts_at"),
    ),
  ].join(" union all ");

  function automations() {
    const initial = next(`select id, scheduled_for as due, version from marketing_campaign
      where status='active' and scheduled_for is not null and evaluated_at is null`);
    // Imports bypass triggers and omit private check rows. Recover due visits
    // once, even when the target had already installed its triggers.
    const changed = next(`select c.id, c.version,
        max(${millis("c.evaluated_at")}+60000, ${millis("c.scheduled_for")}) as due
      from marketing_campaign c left join _nileo_campaign_check d on d.id=c.id
      where c.status='active' and c.scheduled_for is not null and c.evaluated_at is not null
        and (d.pending=1 or c.scheduled_for>c.evaluated_at or
          (d.id is null and (${calendarTrigger} or ${dueVisit})))`);
    const daily = one(`select c.id, c.evaluated_at as due, c.version from marketing_campaign c
      where ${evaluatedCampaign} and (${calendarTrigger} or ${segment} in ('today','birthday'))`);
    let midnight: Deadline | null = null;
    if (daily) {
      const evaluated =
        typeof daily.due === "number"
          ? Temporal.Instant.fromEpochMilliseconds(daily.due)
          : Temporal.Instant.from(daily.due);
      const tomorrow = evaluated
        .toZonedDateTimeISO(salonZone(sql))
        .add({ days: 1 })
        .startOfDay().epochMilliseconds;
      midnight = event(daily.id, Math.max(instant(daily.due) + MINUTE, tomorrow), daily.version);
    }
    return first(initial, changed, midnight, next(crossings));
  }

  return {
    reminders: () => queue("reminder"),
    accountMail: () => queue("account_email_outbox"),
    push: () => queue("push_job"),
    marketing: () => first(queue("marketing_delivery"), automations()),
    approvals: () =>
      next(`select id, approval_expires_at as due, version from appointment
      where approval_state='pending' and status='booked' and deleted_at is null
        and approval_expires_at is not null`),
    bookings: () =>
      next(`select b.appointment_id as id, b.expires_at as due
      from booking_protection b join appointment a on a.id=b.appointment_id
      where b.state='pending' and a.status='booked'`),
    inventory: () =>
      next(`select r.id, r.expires_at as due
      from stock_reservation r join checkout c on c.id=r.checkout_id
      where r.status='reserved' and c.status='open' and c.fulfilled_at is null
        and not exists(select 1 from checkout_payment p where p.checkout_id=c.id and p.status<>'failed')`),
    rewards: () =>
      next(`select r.id, r.expires_at as due
      from checkout_reward r join checkout c on c.id=r.checkout_id
      where r.state='held' and c.fulfilled_at is null and c.appointment_id is null
        and (c.status='void' or (c.status='open' and not exists(
          select 1 from checkout_payment p where p.checkout_id=c.id and p.status<>'failed')))`),
    loyalty: () =>
      next(`select id, expires_at as due from loyalty_lot
      where remaining_points>0 and expires_at is not null`),
    lowStock: () =>
      next(`select id, low_stock_since as due from retail_product
      where low_stock_since is not null and low_stock_alerted_at is null`),
    stockExpiry: () =>
      localDate(
        one(`select l.id, l.expires_on as due from stock_lot l
      join retail_product p on p.id=l.product_id where l.quantity>0 and l.expiry_alerted_at is null
        and l.expires_on is not null and p.active`),
        policy.warningDays,
      ),
    reviews: () => next(reviewDeadline),
    waitlist: () => {
      const [check] = sql
        .exec<{ revision: number }>(
          `select revision from _nileo_offer_check
        where pending=1 and exists(select 1 from waitlist_offer where state='offered')`,
        )
        .toArray();
      if (check) return { key: `offers:${check.revision}`, at: 0 };
      const offer = next("select id, expires_at as due from waitlist_offer where state='offered'");
      const [settings] = sql
        .exec<{ timezone: string; online_booking_enabled: number }>(
          `select timezone,online_booking_enabled from salon_settings where exists(
            select 1 from waitlist_policy where id=1 and json_extract(${document("terms")},'$.enabled')=1)`,
        )
        .toArray();
      if (!settings) return offer;
      if (settings.online_booking_enabled)
        return first(
          offer,
          next(`select id,version, max(${millis("not_before")}, coalesce(${millis("last_scanned_at")}+60000,0)) as due
            from waitlist_entry where state='waiting'`),
        );
      const days = sql
        .exec<{ to_date: string; first_scan: string; total: number }>(
          `select to_date,min(not_before) as first_scan,count(*) as total from waitlist_entry
           where state='waiting' group by to_date`,
        )
        .toArray();
      let expiry = Infinity;
      let waiting = 0;
      for (const day of days) {
        const midnight = Temporal.PlainDate.from(day.to_date)
          .add({ days: 1 })
          .toZonedDateTime(settings.timezone).epochMilliseconds;
        expiry = Math.min(expiry, Math.max(midnight, instant(day.first_scan)));
        waiting += day.total;
      }
      return first(offer, waiting ? event("paused", expiry, waiting) : null);
    },
    calendars: () =>
      next(`select id, coalesce(${millis("last_attempt_at")}+
        case when chain_centre_id is null then 900001 else 120001 end,0) as due from external_calendar`),
    centres: (lastSuccess: number | null) =>
      next("select id, ? as due from chain_centre", lastSuccess === null ? 0 : lastSuccess + HOUR),
    shipments: () =>
      next(`select id, attempts as version, coalesce(${millis("last_attempt_at")}+
        case when status='sending' then 120001 else 60001 end,0) as due
      from chain_stock_shipment where status in ('pending','sending')`),
    reversals: () =>
      next(`select id, attempts as version, coalesce(${millis("last_attempt_at")}+
        case when status='pending' then 120001 when attempts<60 then 60001 else 3600001 end,0) as due
      from chain_payment where status in ('pending','reversing')
        and (status='reversing' or last_attempt_at is not null)`),
    hooks: () =>
      next(`select d.id, d.attempts as version, d.next_attempt_at as due
      from payment_hook_delivery d join payment_hook h on h.id=d.hook_id
      where h.enabled and d.next_attempt_at is not null`),
    hookCleanup: () => {
      const row = one(`select id, created_at as due
        from payment_hook_delivery where next_attempt_at is null`);
      return row
        ? event(row.id, instant(row.due, true) + policy.hookRetentionDays * 86_400_000)
        : null;
    },
    billing: () =>
      next(`select p.id, p.ends_at as due from pass_period p
      join pass_contract c on c.id=p.contract_id
      where c.kind='membership' and c.status='active' and c.renewal_mode='automatic'
        and c.auto_pay_ready and not c.cancel_at_period_end and c.consent is not null
        and p.status='active' and p.ends_at is not null
        and not exists(select 1 from pass_period n where n.contract_id=p.contract_id and n."index">p."index")`),
    invoices: () =>
      first(
        next(
          `select c.id, c.fulfilled_at as due from fiscal_settings s join checkout c on c.fulfilled_at>=s.enabled_at
        where s.enabled and c.status<>'void' and c.total_cents-c.tip_cents between 1 and ?
          and not exists(select 1 from fiscal_invoice i where i.checkout_id=c.id and i.kind in ('F1','F2'))`,
          policy.invoiceLimit,
        ),
        next(`select r.id, r.updated_at as due from fiscal_settings s join checkout_refund r
        join checkout_payment p on p.id=r.payment_id where s.enabled and s.enabled_at is not null
          and r.status='succeeded' and (select sum(i.total_cents) from fiscal_invoice i
          where i.checkout_id=p.checkout_id and (i.kind in ('F1','F2') or i.refund_id is not null))>0
          and not exists(select 1 from fiscal_invoice i where i.refund_id=r.id)`),
      ),
    aeat: (mode: string) => {
      const [row] = sql
        .exec<{ sequence: number; next_attempt: string; pause: string | null }>(
          `select sequence,next_attempt,
          (select max(next_attempt) from fiscal_delivery where finished_at is not null) as pause
      from fiscal_delivery where sequence=(select min(sequence) from fiscal_delivery where finished_at is null)
        and environment=?`,
          mode,
        )
        .toArray();
      if (!row) return null;
      return {
        key: String(row.sequence),
        at: Math.max(instant(row.next_attempt), row.pause ? instant(row.pause) : 0),
      };
    },
  };
}
