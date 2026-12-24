# Automatic client groups, bulk messages and campaign results

## Automatic groups

The server computes nine groups over the current identity of each client (merged identities count once):

| Group | Rule |
| --- | --- |
| Recent first visit (`new`) | First completed visit in the last 30 days |
| Loyal clients (`loyal`) | 3 or more completed visits (a visit group counts once) in the last 3 months |
| Upcoming birthdays (`birthday`) | Birthday in the next 7 salon-local days |
| No visits in N days (`lapsed`) | Visited before and no non-cancelled appointment starting in the last N days (default 60) or later |
| Never booked (`never_booked`) | No non-cancelled appointment |
| Appointment today (`today`) | Non-cancelled appointment starting today, salon time |
| Active gift card (`gift_card`) | Bought a gift card with balance left that has not expired |
| Active package or membership (`pass`) | Holds an active pass in its current period |
| Online booking blocked (`blocked`) | Booking access set to blocked |

`GET /admin/clients/segments?lapsedDays=` returns the count of each group. The client list accepts `segment`, `lapsedDays` and a booking search: `bookedFrom`, `bookedTo` (salon-local dates), `serviceId`, `staffId` and `appointmentStatus`. Without a status, the booking search ignores cancelled appointments. `GET /admin/clients/ids` returns up to 10,000 ids for the same filter.

The web shows the groups with their counts under **Groups**, the booking search on the client list and the active filters as removable chips. Desktop lists the groups with their counts in the group picker and filters its local directory by the ids the server returns (it needs a connection). The mobile app shows the groups as a chip strip above the client list.

## Messages to a selection

On the web client table, and in Desktop's directory after **Select**, the chosen clients can be sent a message. **Send message to N** creates a draft campaign whose audience stores either the explicit ids (`audience.clientIds`, up to 10,000) or, after **Select all N results**, the list filter itself (`audience.filter`). A stored filter is evaluated again when the campaign is reviewed and sent. Commercial consent and contact preferences still apply to every recipient. The 100-contact limit only applies to booking invitations (`selectedClientIds`).

## Client header

The client page shows **New appointment** (with the client already chosen), **Call** and **WhatsApp** when the phone is dialable, completed visits and **Lifetime revenue**. Lifetime revenue is the net collected (payments minus refunds, without gift card or pass sales) across all merged identities. It requires `financialReports` and access to every calendar; otherwise only visits are shown (`GET /admin/clients/:id/lifetime`).

## Campaign results

`GET /admin/marketing/campaigns/:id/attribution?days=7` attributes to a campaign the appointments that a recipient created within N days (1–90, default 7) after a delivery was sent. When several deliveries qualify, the latest one gets the appointment (last touch). Cancelled and deleted appointments are excluded. Net collected uses the same receipt movements as the sales reports. `GET /admin/marketing/overview` adds up every campaign for the Marketing overview. The web shows both. Desktop shows the totals above the campaign list and each campaign's results in its detail.

## Templates, yearly dates and delivery slots

`GET /admin/marketing/templates` serves 15 ready-made campaigns in Spanish and English: welcome, thanks, review request, reactivation, birthday, Christmas, New Year, Valentine's Day, Mother's Day, Father's Day, Black Friday, summer, new season, holiday closure and new service. Choosing one prefills the draft and keeps any audience coming from the client list. The Spanish copy uses gender-neutral wording.

The `annual` trigger sends once a year on a fixed date (`{"kind":"date","month":12,"day":1}`) or on the nth weekday of a month (`{"kind":"weekday","month":5,"weekday":7,"nth":1}`; `nth: -1` is the last one). A date that does not exist in a given year (29 February, a fifth Monday) is skipped that year. `sendWindow` (`morning` 9–12, `afternoon` 16–19, `evening` 19–21, salon time) moves each delivery to the next start of that slot unless it already falls inside it.

Migration `0161_client_segments_marketing.sql` adds `annual_rule` and `send_window` to campaigns, an index for attribution and the weekly windows of timed promotions.
