import {
  intakeAdminQueryKey,
  intakeHistoryQueryKey,
  loyaltyPolicyQueryKey,
  reviewRequestQueryKey,
  stampCardsQueryKey,
  stampNoticesQueryKey,
  stampProgramQueryKey,
} from "@sob/api-client";
import type { SyncEntity, SyncLiveView } from "@sob/contracts";
import {
  calendarEntryQueryKey,
  calendarInboxQueryKey,
  calendarResourceQueryKey,
  inventoryNumberingQueryKey,
  teamShiftWeekKey,
} from "~/lib/admin-queries";
import { waitlistQueryKey } from "~/lib/waitlist-queries";

const calendar = [["admin", "calendar"], calendarEntryQueryKey(), ["availability"]] as const;
const report = ["admin", "report"] as const;
const staffSchedule = [
  ...calendar,
  ["admin", "working-hours"],
  ["date-shifts"],
  teamShiftWeekKey,
  report,
] as const;
const moderation = ["reviews", "admin"] as const;
const commerce = [
  inventoryNumberingQueryKey,
  ["commerce"],
  ["inventory"],
  ["passes"],
  ["gift-cards"],
  ["rewards"],
  ["accounting"],
  ["admin", "report"],
] as const;
const shared: Record<SyncEntity | SyncLiveView, readonly (readonly string[])[]> = {
  appointment: [
    ...calendar,
    reviewRequestQueryKey,
    moderation,
    ["admin", "appointment-context"],
    ["admin", "client"],
    ["admin", "clients"],
    ["admin", "report"],
    ["commerce", "unpaid"],
    calendarInboxQueryKey,
  ],
  client: [
    reviewRequestQueryKey,
    ["marketing-consent", "admin"],
    ["admin", "clients"],
    ["admin", "client"],
    ["admin", "calendar"],
    report,
    ["waitlist"],
  ],
  client_care: [["client-care"]],
  service: [
    ...calendar,
    ["admin", "services"],
    ["appointment-catalog"],
    ["services"],
    ["staff"],
    ["admin", "staff"],
    ["admin", "report"],
    ["combinations"],
  ],
  service_staff: [
    ...calendar,
    ["admin", "staff"],
    ["admin", "services"],
    ["appointment-catalog"],
    ["services"],
    ["staff"],
    ["combinations"],
  ],
  staff: [
    ...calendar,
    teamShiftWeekKey,
    reviewRequestQueryKey,
    moderation,
    ["admin", "staff"],
    ["admin", "staff-access"],
    ["admin", "staff-capacity"],
    ["admin", "report"],
    ["staff"],
    ["combinations"],
  ],
  working_hours: staffSchedule,
  date_shift: staffSchedule,
  time_off: [...calendar, ["admin", "time-off"], teamShiftWeekKey, report],
  salon_settings: [
    ...calendar,
    ["admin", "settings"],
    ["admin", "report"],
    ["salon"],
    ["booking-peak-price"],
    ["commerce", "transactions"],
    teamShiftWeekKey,
  ],
  commerce: [...commerce, ["admin", "calendar"], ["admin", "appointment-context"]],
  waitlist: [waitlistQueryKey, calendarResourceQueryKey],
  inbox: [calendarInboxQueryKey],
  review_requests: [reviewRequestQueryKey, moderation],
  portfolio: [["portfolio"]],
  marketing: [["marketing"]],
  promotions: [
    ["rewards", "promotions"],
    ["creative", "promotions"],
  ],
  loyalty: [
    loyaltyPolicyQueryKey,
    ["rewards", "admin"],
    stampProgramQueryKey,
    stampCardsQueryKey,
    stampNoticesQueryKey,
  ],
  intake_forms: [intakeAdminQueryKey],
  intake_records: [intakeHistoryQueryKey],
  booking_policy: [["booking-policy"], ["admin", "booking-policy"]],
  email_delivery: [["admin", "email-delivery"]],
  whatsapp_desk: [["admin", "whatsapp", "deliveries"]],
  whatsapp_settings: [["admin", "whatsapp", "connection"]],
  resource_catalogue: [...calendar, ["appointments"], ["admin", "resources"]],
  service_combinations: [["combinations"]],
  peak_prices: [["peak-price-policy"], ["booking-peak-price"]],
  messages: [["messages"]],
};

export function liveQueryKeys(changes?: Iterable<SyncEntity | SyncLiveView>) {
  const unique = new Map<string, readonly string[]>();
  for (const entity of changes ?? (Object.keys(shared) as (SyncEntity | SyncLiveView)[]))
    for (const key of shared[entity]) unique.set(JSON.stringify(key), key);
  if (unique.has(JSON.stringify(["commerce"]))) {
    unique.delete(JSON.stringify(["commerce", "transactions"]));
    unique.delete(JSON.stringify(["commerce", "unpaid"]));
  }
  return unique.values();
}
