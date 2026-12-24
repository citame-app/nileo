# 0032. Online payments through interchangeable providers

Date: 2026-12-06. Status: accepted.

## Decision

Online card and Bizum payments are no longer tied to Redsys. The payment methods are
`online_card` and `online_bizum` (migration `0135` renames the old `redsys_*` values), and each
payment stores the `provider` that holds its order plus the provider's capture reference. Redsys,
Stripe and Addon Payments implement one `PaymentGateway` interface. `PAYMENT_PROVIDER` picks the one
that takes new payments; every provider with complete credentials keeps settling notifications and
sending refunds for the payments it holds, so switching provider never strands money. See
[payments](../payments.md).

Hosted pages are either a signed POST form (Redsys, Addon) or a provider link (Stripe Checkout). The
contracts allow only the known provider origins. Stripe sessions are created after the database
transaction commits, never while the receipt is locked.

## Consequences

- One provider is active at a time; the salon cannot offer Stripe and Redsys side by side.
- Bizum and automatic membership renewals remain Redsys features.
- Older desktop builds that send `redsys_card` must be updated; nothing was deployed with the old
  names.
- Addon Payments signs only the order in its response, so its notifications use the amount Nileo
  signed in the request.
