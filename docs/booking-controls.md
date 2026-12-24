# Booking controls

Five salon-level controls over how appointments get into the calendar. Migration
`0164_booking_controls` adds the settings and appointment columns.

## Group bookings

`POST /appointments/group` books 2–8 people at the same start time. Every guest gets an ordinary
appointment (own client, professional and services) and all of them share `groupBookingId`, which
is also the idempotency key: repeating the request returns the same group. The whole group is one
transaction, so if one guest does not fit, nobody is booked. `GET /appointments/group/:id` lists
the members. Staff only (`editCalendar`).

Web (New appointment → "Group") and mobile (New booking → add people) create groups; the
appointment drawer, the mobile detail and the desktop calendar mark group members. The desktop
"visit" (`visitGroupId`, itinerary) is a different thing: one client moving through several
services, not several clients.

## Manual confirmation of online bookings

Settings `onlineApprovalRequired` and optional `onlineApprovalExpiryHours` (1–168). When on, a
booking made by a client is stored with `status = booked` and `approvalState = pending`, so it
holds the slot like any other appointment, but no confirmation or reminders are sent.

- `GET /appointments/pending-approvals` lists them for staff (own calendar for professionals).
- `POST /appointments/:id/approval` with `{ version, decision: "accept" | "reject", message? }`.
  Accepting sends the confirmation and schedules reminders (unless a deposit is still pending,
  in which case the deposit confirmation does it). Rejecting cancels through the normal path and
  the client is told, with the message as the cancellation note.
- The worker rejects pending bookings whose `approvalExpiresAt` has passed (every 60 s).

Web shows a "To confirm" badge and sheet in the calendar toolbar, desktop lists them at the top of
the inbox, mobile adds a "Pending" segment to the inbox and counts them in the tab badge. Pending
appointments render dashed/outlined in every calendar, and the client sees "pending confirmation"
in their account.

## Overbooking

Staff with the `overbook` permission (owner, manager, receptionist) may send `overbook: true` on
create or reschedule. If the professional has no capacity left, the appointment is still created,
flagged `overbooked`, and the audit entry records it. Clients can never overbook. In the database
an overbooked appointment keeps an inactive `staff_reservation`, so the no-overlap constraint
ignores it, while availability (`staffOccupied`) still counts it as busy.

UIs only offer "Reservar igualmente" after the normal booking failed because the slot is taken
(web and mobile on create, desktop on the new-booking form).

## Avoid gaps between appointments

`avoidBookingGaps`: public availability (and client reschedule availability) only offers starts
that touch an existing appointment, time off, or the start/end of the working range. Staff
availability is unchanged, and bookings by clients outside those edges are rejected.

## Client reschedule limit

`clientRescheduleMinHours` (1–720): clients cannot move an appointment online when it starts
within that many hours. The API rejects it (`forbidden`) and the client account hides the
reschedule action with an explanation. Cancellation keeps following the booking protection
window.
