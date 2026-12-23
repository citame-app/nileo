# Payments and cash register

Current implementation serves one location: there is no multi-centre mode, no SaaS tenancy and no platform subscription. It never takes card numbers or CVV. The payment provider hosts card (and, with Redsys, Bizum) entry; the application stores accounting records and verified outcomes. Online payments are disabled until a merchant account is configured.

## Payment providers

The owner can open **Settings → Integrations → Payment gateways** to configure Stripe, Redsys or Addon Payments. Start with test credentials. Copy the notification URL to the provider and check the credentials. Stripe checks read access to Checkout Sessions. Redsys and Addon check the format locally. Complete a sandbox payment and confirm that the signed notification settles the order before enabling live payments. Live activation requires explicit confirmation.

Saving a selection takes effect immediately on this installation. Disabling new online payments retains credentials for refunds and pending notifications. Each provider has one credential set. Settle pending orders before replacing it or changing environments. Automatic Redsys renewals remain server-managed and continue independently. When recurring billing is enabled, replace Redsys keys on the server.

Dashboard credentials override that provider's environment variables. They are encrypted using a key derived from `BETTER_AUTH_SECRET`. Back up this secret separately from the database. Rotation requires re-encrypting saved settings before changing the secret. Unreadable settings block payment operations.

Until the first dashboard change, `PAYMENT_PROVIDER` selects the provider for new online payments.

| Provider | Value | Card | Bizum | Automatic membership renewal | Notification URL |
| --- | --- | --- | --- | --- | --- |
| Redsys | `redsys` | Hosted payment form | When enabled on the terminal | Yes (MIT) | `<origin>/api/payments/redsys/notify` |
| Stripe | `stripe` | Stripe Checkout | No | No | `<origin>/api/payments/stripe/notify` (webhook) |
| Addon Payments | `addon` | Hosted Payment Page (HPP) | No | No | `<origin>/api/payments/addon/notify` |

Payments record the method (`online_card` or `online_bizum`) and the provider that holds the order. Refunds, late notifications and receipts always use that provider. If you switch providers, keep the earlier provider's credentials configured until its pending orders and refunds are settled: Nileo keeps answering its notifications and sending its refunds while the new provider takes new payments. A provider's signature only settles orders that provider holds.

Adding a provider means writing an adapter for `PaymentGateway` in `apps/api/src/payments`, registering it in `registry.ts`, listing it in `PAYMENT_PROVIDERS` and in the contracts (`paymentProviderSchema`, plus the allowed hosted page origins), and adding its configuration in `config.ts`. The notification route `/api/payments/<provider>/notify` and the per-payment provider column need no changes.

## Prepare Stripe

1. In the Stripe Dashboard, create a secret key or a restricted key with write access to Checkout Sessions and Refunds. `sk_test_`/`rk_test_` keys use test mode; `sk_live_`/`rk_live_` keys use live mode and require HTTPS.
2. Add a webhook endpoint to `<origin>/api/payments/stripe/notify` with the events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` and `checkout.session.expired`. Copy its signing secret (`whsec_...`).
3. Set `PAYMENT_PROVIDER=stripe`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (both accept `_FILE`).
4. Customers pay on Stripe Checkout and return to `<origin>/payments/<order>`. Only the signed webhook settles the payment; webhooks older than five minutes, from the other mode or for sessions not created by Nileo are ignored. An expired session fails the attempt, and a new one can be started.
5. Refunds go to the captured PaymentIntent with an idempotency key per refund. A pending or lost refund response stays in reconciliation, like any other provider.

Nileo pins Stripe API version `2024-06-20`. Bizum and automatic renewals are not offered with Stripe.

## Prepare Addon Payments

1. Obtain from Addon Payments (Comercia Global Payments) the Merchant ID, the sub-account (usually `internet`), the shared secret and the rebate (refund) password.
2. Ask Addon Payments to allow `MERCHANT_RESPONSE_URL`, or set the response URL in their portal to `<origin>/api/payments/addon/notify`.
3. Set `PAYMENT_PROVIDER=addon`, `ADDON_MERCHANT_ID`, `ADDON_ACCOUNT`, `ADDON_SHARED_SECRET`, `ADDON_REBATE_PASSWORD` and `ADDON_ENVIRONMENT=test`. Secrets accept `_FILE`.
4. The Hosted Payment Page posts the signed result to Nileo and shows the customer Nileo's reply, which links back to the receipt. Nileo checks the SHA-1 signature over the timestamp, merchant, order, result, message, PASREF and authorisation code; the order's amount was signed in the request.
5. Refunds are sent as `rebate` requests to the Remote API with the stored PASREF and authorisation code. Without a rebate password, refund in the Addon portal and reconcile the refund in Nileo.
6. Complete Addon's sandbox tests (`hpp.sandbox.addonpayments.com`) before switching `ADDON_ENVIRONMENT=live`, which requires HTTPS.

## Prepare Redsys

Set `PAYMENT_PROVIDER=redsys`.


1. Obtain the merchant/FUC, terminal and signing key from the bank. Use the bank-provided key; do not invent a key or use the public fixtures in the unit tests.
2. Set `PAYMENT_PROVIDER=redsys`, `REDSYS_MERCHANT_CODE`, `REDSYS_TERMINAL`, `REDSYS_SECRET_KEY` and `REDSYS_ENVIRONMENT=test`. The API also accepts `REDSYS_SECRET_KEY_FILE` for a mounted secret in a custom deployment. Keep secrets out of the web build and version control.
3. Set the existing public web origin (`PUBLIC_URL` in production Compose). The callback is `<origin>/api/payments/redsys/notify`. The browser returns to `<origin>/payments/<order>`. Bank callbacks need a publicly reachable HTTPS deployment; localhost fixtures do not establish real bank connectivity.
4. Configure and review EUR catalog prices deliberately. The sample catalog is in EUR; changing currency is not an exchange-rate conversion. An EUR terminal must never charge an ARS price as EUR implicitly.
5. Enable `REDSYS_BIZUM_ENABLED=true` only after Bizum is activated on that terminal. Card/Bizum remain unavailable while the provider is disabled.
6. Complete the bank's test/approval procedure with its own test credentials before switching `REDSYS_ENVIRONMENT=live`. Live configuration requires HTTPS.

Default endpoints, signing version and the public reference vector follow the current official Redsys documentation:

- [Signing](https://pagosonline.redsys.es/desarrolladores-inicio/documentacion-operativa/firmar-una-operacion/)
- [Hosted payments](https://pagosonline.redsys.es/desarrolladores-inicio/documentacion-operativa/autorizacion/)
- [Refunds](https://pagosonline.redsys.es/desarrolladores-inicio/documentacion-operativa/devolver-o-anular-un-pago/)

## Operator workflow

Open **Sales & register**. The owner, a manager or reception opens the cash register with the physically counted opening cash. Operators create a sale or open checkout from an EUR appointment; appointment prices come from its saved service snapshots. Discounts and tips are integer cents, and prices include the configured tax component. Receipts are accounting receipts, not a separately certified fiscal-invoicing integration.

Cash payments require an open drawer. External-card records mean a payment already collected on an external terminal; recording one does not charge a card. Split payments cannot exceed the balance. One unresolved online attempt blocks another collection until the result is known. Closing the register records the expected cash, actual count and difference; that count cannot subsequently be rewritten. Cash withdrawals and refunds cannot spend cash absent from the drawer.

Printing uses an isolated receipt document. It excludes register balances, other sales, operator controls and bank forms. Product/service descriptions are inserted as text, never executable markup.

### Counter methods, tips and receipt footer

**Settings → Counter and receipts** (owner only) controls what the counter offers:

- **Payment methods.** The built-in cash and card methods can be turned off or renamed. The owner can also add methods such as Bizum on the salon's phone, a bank transfer or PayPal. Each one has a type. Cash goes through the drawer and counts in the register. Card and other methods are recorded as already collected outside Nileo, so they never charge anything. A payment keeps the method's name from the moment it was taken (`method_label`), so later renames never rewrite receipts. The sales report and its CSV group payments by that name. Older clients that send only `cash` or `external_card` still work, and the server assigns them to the built-in method. A disabled method is refused. Changes are audited.
- **Tips.** When tips are off, the tip field is hidden in web, Desktop and mobile, and the server rejects a tip.
- **Receipt footer.** Up to 500 characters, printed at the end of receipts and invoices and added to receipt emails.

### Changing an appointment receipt

Until a receipt has a payment, staff can change what it charges: the price of a booked service, extra services and products, custom amounts, the discount and the tip. The server voids it and creates another one for the same appointment (`POST /admin/commerce/checkouts/:id/revise`), so a repeated request never applies twice. Booked services keep their professional. Services priced "from" cannot go below their minimum. A changed line keeps the booked price in `adjustedFromCents` and the change is audited as `commerce.booked_prices_changed`. Receipts with a deposit, a reward or an imported Booksy balance cannot be changed this way.

### Connected terminals

A counter method can have a **terminal**: a card terminal, a cash machine or a function that drives one. The owner connects it in **Settings → Counter and receipts** of the web app, the mobile app or Nileo Desktop (**Settings → Payments and terminals**) with an address, tests it and copies the signing secret, which is shown once. From then on the web app, Nileo Desktop and the mobile app offer **Send X € to the terminal** for that method, and **Record without sending** for a payment already collected.

1. The server checks that the payment would be accepted (balance, open drawer for cash) and sends `payment.requested` with the amount to the address.
2. The receipt waits. Other payments and voiding are refused until the terminal answers, staff cancel, or five minutes pass.
3. The device answers in the response itself (up to two minutes) or later at the callback address. An approval records the payment with that method; a refusal leaves the balance as it was and shows the reason.

An approval that arrives after cancelling or expiring is still recorded if the receipt can take it. If it cannot, or the device collected another amount, the charge stays **unrecorded** on the receipt until someone records it or marks it as sorted out. No collected money is dropped silently. Refunds are not sent to the terminal: make them on the device and record them in Nileo.

A visit with several appointments can be collected with **one** charge from the web app or Desktop. The server sends the reviewed total and, once approved, records a payment on every receipt in the same transaction. While it waits, all of those receipts are held. If a balance changed in the meantime, nothing is recorded and the charge stays unrecorded for review.

The messages, signatures and an example function are in [integrations.md](integrations.md#cobros-terminales-y-avisos) (Spanish).

### Payment notifications

The same settings page lists up to 20 addresses that receive `payment.succeeded` and `payment.refunded` for every payment, whatever its method: counter, online, gift card or pass. Each one can be limited to payments or refunds. A database trigger queues the notification in the same transaction as the payment, so a crash cannot lose it. Failed deliveries are retried after 30 seconds, 2 and 10 minutes, and 1, 6 and 24 hours. The settings page shows recent failures and can retry them.

### Changing an open receipt

An appointment receipt without payments can still take add-ons, products, a manual discount and a tip from **Add items, discount or tip**. The server voids the receipt and creates the new one in a single transaction. It is refused once there is a payment, a reward, a deposit or an external balance.

### Receipt email and per-line professional

**Email receipt** on any receipt that is not void uses the transactional email outbox. It defaults to the client's email, and the operator can change it. The email lists the lines, totals, payments by name, the issued invoice number with its AEAT verification link, and the footer. Each send is audited, with a flag for whether it went to the client's own address. Sends are limited to 20 per operator every 10 minutes and one per recipient per minute.

Each sale line carries the professional it is credited to. In the point of sale, the line defaults to the appointment's professional for booked services and to the seller for anything else. Staff who can see every sale can change it per line. Commissions and the staff reports use the line's professional. After checkout, **Change** on a receipt line (needs *manage commissions*) credits it to someone else without touching amounts, payments or the fiscal invoice. Commissions are recalculated and the change is audited with the previous and new professional per line.

### Cancellation and no-show fees

When a protected booking is cancelled late or marked as a no-show, the policy fee is calculated on the protected receipt total. Any deposit kept counts against it. Whatever the deposit did not cover, including when there was no deposit or it was waived, becomes a pending **cancellation fee**. A trusted-customer exemption or an expired hold records no fee. Pending fees appear under **Pending → Cancellation fees** in web, Desktop and mobile. The web also shows them on the appointment. **Charge fee** opens a counter receipt with a single 0 % VAT indemnity line, paid like any other receipt. A card is never charged automatically. **Waive fee** needs the refunds permission and a reason (3–300 characters). It voids an unpaid fee receipt if there is one and is audited. A fee counts as collected once its receipt is paid.

In Nileo Desktop, **Open receipt in Nileo Cloud** opens the same receipt in the browser as the signed-in operator. Use that receipt to start a hosted card or Bizum payment when configured. Desktop refreshes the receipt from the server when the commerce event arrives. The bank callback determines the recorded payment status.

### Several cash drawers and reopening

**Settings → Counter** sets how many cash drawers can be open at once (1–20, default 1) and whether each professional has their own drawer. With several drawers, each one has an optional name; cash sales, refunds and adjustments go to the operator's own drawer, then to a shared one. A closed drawer can be reopened by someone with the cash and refunds permissions, with a reason (3–300 characters); the reopening is audited with the previous count. Desktop shows the drawer name, its professional and how many times it was reopened.

### Internal consumption

**Internal use** in the point of sale takes the basket's products out of stock without a sale, with a reason and the professional who used them (`POST /admin/inventory/internal-use`, write-inventory permission). Each line is a stock movement with reason `internal_use`, audited as one operation.

### Provider payouts and settlement

**Commerce → Payouts** (financial reports permission) shows what the online payment provider pays to the bank:

- **Stripe** lists its balance and payouts, and the charges, refunds and fees inside each payout, matched to Nileo payments by provider reference or order number.
- **Redsys and Addon Payments** settle through the acquiring bank, so they use **manual reconciliation**: import the bank or provider settlement CSV (semicolon, comma or tab; Spanish or English amounts). Rows are matched by order number; the result lists matched rows, amount differences, orders Nileo does not know and Nileo payments in the file's dates that the file does not include. The import is not stored.

The provider stays the source of truth for settlement (see ADR 0032); Nileo only reads it.

## Bank authority and recovery

- Browser return/query parameters cannot mark an order paid. A signed server notification must match the persisted order, amount, currency, merchant, terminal and operation.
- Replayed notifications and repeated payment requests do not add another capture. Concurrent partial payments serialize against the checkout. Idempotency keys reject changed request bodies.
- Late/contradictory successful bank results are retained as received funds needing reconciliation/refund, rather than disappearing from the ledger. Excess money is visible on the receipt.
- If a customer abandons an online attempt, the owner or a manager can reconcile it in the web or Desktop receipt after the initial processing window and checking the bank portal. Match the bank order and amount before selecting the confirmed outcome. A reference is required and the change is audited. After an uncertain Desktop response, reload the receipt before submitting another review.
- The owner or a manager requests a refund against a captured payment. Cash refunds are recorded against the current drawer; online refunds are reserved first and then sent to Redsys once. Pending reservations count against the refundable balance.
- A lost/invalid bank refund response is ambiguous: it may follow a completed refund. Such a request is not retried automatically. Reconcile it against the bank portal with a reference. A crash after dispatch also requires this recovery; in-flight work cannot be reconciled immediately.
- An authorized operator can cancel an unsent refund reservation in Cloud or Desktop. Cancellation releases the amount and any held pass visits, leaves a timestamped entry on the receipt, and is audited. Sending and cancellation compete for the same reservation lock. Once dispatch starts, use the reconciliation workflow.
- Desktop separates **Reserve bank refund** from **Send refund to the bank**. The second review shows the order, amount, refund reference and reason. Match the refund reference when several refunds share an amount and order. If dispatch or reconciliation is uncertain, reload the receipt before acting again. Desktop stores the reviewed reservation on the device before submitting it. **Verify or resume reservation** in the same receipt replays the same request after a restart, without dispatching to the bank. A review from before a server restore must be checked against the restored receipt and discarded locally before creating a fresh reservation.
- Cloud and Desktop quote package and membership refunds from the receipt, using the number of unused visits to return. Select zero visits to quote a refundable overpayment or the refundable fee for a membership that grants access without visits. The server checks the quoted amount and visit count again before recording the refund or reserving the visits for a bank refund.
- Keep the same merchant/terminal/signing key while attempts are unresolved. Plan bank-credential changes after reconciling the outstanding queue.

All financial mutations are audited. No raw bank notification, card details, signing key or provider exception is stored in the accounting ledger or access logs. The standalone notification worker and bootstrap container do not need bank credentials.

## Verification

Reference signing and refund-adapter tests pass on the pinned Bun 1.4.4 image with networking disabled. Real-Postgres tests cover ownership/RBAC, CSRF, immutable appointment prices, idempotency, callback tampering, bank declines, late captures, overcollection races, refunds, uncertain dispatches and cash reconciliation. React tests cover the forms and print isolation. A real Chromium mobile exploration and four mobile/desktop light/dark Playwright cases verify partial cash/card payments, receipts, refunds, register differences, no horizontal overflow and no serious/critical axe findings.

No real bank charge, refund, enrollment or production callback has been performed. Inventory fulfillment and commission/financial reports are now implemented. Deposits/booking holds and entitlements are separate remaining items in [FEATURE-EXPANSION.md](FEATURE-EXPANSION.md).

## Automatic membership renewal

Recurring payment is disabled by default. To activate it later, configure the existing Redsys terminal/secret/environment, set `REDSYS_RECURRING_ENABLED=true` and supply a separate `PAYMENT_TOKEN_ENCRYPTION_KEY` containing exactly 32 random bytes encoded as base64 (`openssl rand -base64 32`). `_FILE` secret mounting is supported. Back up this key securely with the operational recovery procedure; do not reuse an authentication or bank signing secret. An unavailable key suspends billing before any bank request.

Production Compose passes these settings to the API. If supplying `PAYMENT_TOKEN_ENCRYPTION_KEY_FILE`, mount the secret at that path in an override for the API service and leave the plain variable empty. The API reads the file only when automatic billing is enabled. The notification worker and first-owner setup keep automatic billing disabled and receive neither key variant.

Customers explicitly accept the displayed frozen plan price and interval. Hosted card checkout requests the initial bank reference; subsequent renewals use signed MIT REST requests. Bizum, cash and gift value do not establish a recurring card mandate. Each opaque reference is encrypted with AES-GCM and bound to its contract, merchant, terminal, environment and currency. Card numbers and CVV are never accepted or stored by the application. Missing or malformed reference metadata does not discard a confirmed payment.

The API runs the billing scheduler independently of email configuration. Several API replicas may run it: a locked contract, unique period and durable pending payment claim prevent duplicate dispatch. An existing unpaid manual renewal invoice takes precedence. The scheduler uses the agreed price and skips elapsed unpaid cycles after downtime; it does not back-bill missed periods. Unknown outcomes remain pending and are never retried automatically. Check the bank portal and use the existing reconciliation workflow; a confirmed decline requires a manual renewal payment.

Cancellation prevents future claims and erases the local encrypted capability. An in-flight bank request may still settle; its period remains funded and can be returned through the usual refund workflow. An entire-period refund or cancellation of an unpaid renewal also stops future renewals. Already paid benefits keep their recorded dates. Account eligibility, changed terms, discontinued services, expired references and vault failures suspend automatic payment for review.

After restoring an older database backup, keep the bank provider and recurring feature disabled until captured orders, refunds and cancellation records have been reconciled against the bank. Do not replay dispatch claims. Production smoke forces both payment and recurring settings off, regardless of inherited deployment variables. Notification workers do not receive bank keys in Compose.

Local verification: `bun run --cwd apps/web build`, followed by `bun run --cwd apps/web e2e:recurring`. This opt-in suite starts an isolated test database/API on localhost:4300 and web server on localhost:4273, intercepts the hosted-bank destination, validates its signed form and issues fixture callbacks. It cannot send a charge to Redsys. The regular browser suite excludes this fixture-only test. Real terminal activation and bank acceptance testing await the actual merchant account.

Primary specifications: [Redsys MIT integration](https://pagosonline.redsys.es/desarrolladores-inicio/documentacion-funcionalidades-avanzadas/tokenizacion/tokenizacion-mit/), [CIT integration](https://pagosonline.redsys.es/desarrolladores-inicio/documentacion-funcionalidades-avanzadas/tokenizacion/tokenizacion-cit/) and [parameter definitions](https://pagosonline.redsys.es/desarrolladores-inicio/integrate-con-nosotros/parametros-de-entrada-y-salida/).
