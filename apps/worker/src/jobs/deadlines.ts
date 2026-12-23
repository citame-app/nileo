import { clientIdentities } from "../database/clients";
import type { Deadline, JobStorage } from "./scheduler";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const millis = (column: string) =>
  `case when typeof(${column})='text' then round(unixepoch(${column}, 'subsec')*1000) else ${column} end`;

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
const instant = (date: string | number) => (typeof date === "number" ? date : Date.parse(date));
const event = (id: string | number, at: number, version: string | number = 0): Deadline => ({
  key: JSON.stringify([id, at, version]),
  at,
});

function first(...deadlines: (Deadline | null)[]) {
  return deadlines.filter((d) => d !== null).sort((a, b) => a.at - b.at)[0] ?? null;
}

export function salonDeadlines(
  sql: JobStorage["sql"],
  now: () => number,
  policy: { warningDays: number; invoiceLimit: number; hookRetentionDays: number },
) {
  sql.exec(`create index if not exists _nileo_loyalty_due on loyalty_lot(expires_at,id)
    where remaining_points>0 and expires_at is not null`);
  sql.exec(`create index if not exists _nileo_hook_cleanup on payment_hook_delivery(created_at,id)
    where next_attempt_at is null`);
  sql.exec(`create index if not exists _nileo_completed_updated on appointment(updated_at)
    where status='completed' and deleted_at is null`);

  function one(query: string, ...args: (number | string | null)[]) {
    return sql
      .exec<DueRow>(`select * from (${query}) order by due, id limit 1`, ...args)
      .toArray()[0];
  }
  function next(query: string, ...args: (number | string | null)[]) {
    const row = one(query, ...args);
    return row && row.due !== null ? event(row.id, instant(row.due), row.version) : null;
  }

  function zone() {
    return (
      sql.exec<{ timezone: string }>("select timezone from salon_settings limit 1").toArray()[0]
        ?.timezone ?? "Europe/Madrid"
    );
  }

  function localDate(row: DueRow | undefined, daysBefore = 0) {
    if (!row) return null;
    const at =
      row.due === 0
        ? 0
        : Temporal.PlainDate.from(String(row.due))
            .subtract({ days: daysBefore })
            .toZonedDateTime(zone()).epochMilliseconds;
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
      claimed ? event(claimed.id, instant(claimed.due) + 1, claimed.version) : null,
    );
  }

  function automations() {
    const initial = next(`select id, scheduled_for as due, version from marketing_campaign
      where status='active' and scheduled_for is not null and evaluated_at is null`);
    const daily = one(`select id, evaluated_at as due, version from marketing_campaign
      where status='active' and trigger in ('birthday','annual') and evaluated_at is not null`);
    let midnight: Deadline | null = null;
    if (daily) {
      const evaluated = instant(daily.due);
      const tomorrow = Temporal.Instant.fromEpochMilliseconds(evaluated)
        .toZonedDateTimeISO(zone())
        .add({ days: 1 })
        .startOfDay().epochMilliseconds;
      midnight = event(daily.id, Math.max(evaluated + MINUTE, tomorrow), daily.version);
    }
    const visit = `select c.id, c.version,
        max(${millis("c.evaluated_at")}+60000, ${millis("a.ends_at")}+c.delay_minutes*60000) as due
      from marketing_campaign c cross join appointment a
      where c.status='active' and c.trigger in ('first_visit','inactive') and c.evaluated_at is not null
        and a.status='completed' and a.deleted_at is null`;
    // Keep the updated-at and ends-at ranges separate so SQLite can seek in both indexes.
    const visits = next(`${visit} and a.updated_at>c.evaluated_at union all
      ${visit} and a.ends_at>strftime('%Y-%m-%dT%H:%M:%fZ',c.evaluated_at,'-'||c.delay_minutes||' minutes')`);
    return first(initial, midnight, visits);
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
    gifts: () =>
      localDate(
        one(
          `select id, coalesce(send_on,0) as due, version from gift_card
      where recipient_email is not null and recipient_notified_at is null and status='active'
        and balance_cents>0 and (expires_at is null or ${millis("expires_at")}>?)`,
          now(),
        ),
      ),
    reviews: () => next(reviewDeadline),
    waitlist: () =>
      first(
        next("select id, expires_at as due from waitlist_offer where state='offered'"),
        next(`select id, max(${millis("not_before")}, coalesce(${millis("last_scanned_at")}+60000,0)) as due
        from waitlist_entry where state='waiting' and exists(
          select 1 from waitlist_policy where id=1 and json_extract(terms,'$.enabled')=1)`),
      ),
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
        ? event(row.id, instant(row.due) + policy.hookRetentionDays * 86_400_000 + 1)
        : null;
    },
    billing: () =>
      next(`select p.id, p.ends_at as due from pass_period p
      join pass_contract c on c.id=p.contract_id
      where c.kind='membership' and c.status='active' and c.renewal_mode='automatic'
        and c.auto_pay_ready and not c.cancel_at_period_end and c.consent is not null
        and p.status='active' and p.ends_at is not null
        and not exists(select 1 from pass_period n where n.contract_id=p.contract_id and n."index">p."index")`),
    cloud: () =>
      next(`select id, 0 as due, version from (
      select a.id, v.delivered, coalesce((select sum(part.version) from appointment_visit_part vp
        join appointment part on part.id=vp.appointment_id where vp.visit_id=a.id), a.version) as version
      from cloud_visit v join appointment a on a.id=v.appointment_id
      join integration_api_key k on k.id=v.key_id join "user" u on u.id=k.created_by
      where k.cloud and k.revoked_at is null and u.role='owner') where version>delivered`),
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
    b2b: () =>
      next(`select b.seq as id, 0 as due
      from fiscal_b2b b left join fiscal_b2b_receipt r using(message_id)
      where b.direction='out' and r.message_id is null`),
    aeat: (mode: string) => {
      const row = one(
        `select sequence as id,
        max(${millis("next_attempt")}, coalesce((select max(${millis("next_attempt")})
          from fiscal_delivery where finished_at is not null),0)) as due
      from fiscal_delivery where sequence=(select min(sequence) from fiscal_delivery where finished_at is null)
        and environment=?`,
        mode,
      );
      return row ? { key: String(row.id), at: instant(row.due) } : null;
    },
  };
}
