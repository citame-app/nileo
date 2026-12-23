# @nileo/booking

Embed bookings on your own site with one HTML tag, or build a custom flow with the typed browser client. The components use Lit and [UI SDK](https://ui-sdk.dev/). Nileo manages availability, client verification, pricing and payment credentials.

## Prepare Nileo

1. Run the Nileo API and web proxy with support for `/api/booking/v1`. As the owner, open **Settings → Integrations → Embedded bookings**. Uncheck **Use server domains**, enter one HTTPS origin per line and save. Use the site that hosts the component, including any non-default port. Saving replaces the list immediately. Removing a site also stops status reads there, so plan changes around pending payments. To manage the default list at deployment instead, set the following on the **API** and restart it.

   ```dotenv
   NILEO_BOOKING_ORIGINS=https://www.example.com,https://shop.example.com
   ```

   The list defaults to empty, which disables these endpoints. Include the Nileo origin too if embedding there. Use exact HTTPS origins without paths or wildcards. HTTP loopback is supported only in development and tests. Leave cookie-based sign-in origins unchanged.
2. Enable online booking, assign online services to visible professionals and set their hours. Configure outbound email. With `NILEO_DISABLE_PUBLIC_SIGNUP=true`, only existing verified clients can book. Staff and owner accounts cannot be claimed. The web app can run with `NILEO_ADMIN_ONLY=true`.
3. Configure your payment provider and webhook in Nileo if accepting online payments. Test the entire flow in the provider sandbox before switching to live. Keep the public return URL and webhook reachable.

## Optional Cloudflare Turnstile

Create a [Turnstile widget](https://developers.cloudflare.com/turnstile/get-started/widget-management/dashboard/) for the hostnames where your customers book. In **Embedded bookings**, enable Turnstile, enter the site key and secret and save. Only the site key is public. Leave the secret blank on later edits to keep it. Disable the check to optionally remove both keys. A custom empty origin list blocks all sites, including those in the environment. **Use server domains** restores the environment list.

Update the storefront component before enabling this setting. The element loads Cloudflare only when a code is requested and protection is active. Allow `https://challenges.cloudflare.com` in the storefront's CSP `script-src` and `frame-src`. Test with a real storefront after configuring the keys. If verification fails or Cloudflare cannot be reached, email delivery is blocked.

For a custom client, read `turnstileSiteKey` from the catalog. When present, [render Turnstile](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/) using that site key and action `nileo_booking`. Pass the fresh token as `turnstileToken` in each `requestCode` call, including resends. Never send the secret to the storefront.

## Install

To build the distributable from a checkout, run `bun install --frozen-lockfile` at the root and `npm pack` inside `packages/booking`. Install the resulting file in the consuming app.

```sh
npm install /path/to/nileo-booking-0.1.0.tgz
```

Once published, use `npm install @nileo/booking`. Import once in the browser entry point, after hydration for SSR apps.

```js
import "@nileo/booking";
```

```html
<nileo-booking base-url="https://agenda.example.com" locale="es"></nileo-booking>
```

Use the **Nileo web origin** for `base-url`. The client appends `/api/booking/v1`. For plain HTML, copy `dist/booking.js` and `dist/THIRD_PARTY_LICENSES.txt` to your own static assets and load `<script type="module" src="/assets/booking.js"></script>` instead of importing the package. See [the standalone example](examples/index.html). Replace its example origin and serve it over HTTPS. Opening the file directly gives it an opaque origin.

## Customize

```html
<style>
  nileo-booking {
    --nileo-accent: #623e70;
    --nileo-tint: #f7f3fa;
    --nileo-heading-font: Georgia, serif;
    --nileo-radius: 18px;
  }
  nileo-booking::part(primary) { font-weight: 700; }
</style>
<nileo-booking base-url="https://agenda.example.com" locale="en">
  <strong slot="brand">Studio Lino</strong>
  <span slot="intro">Choose your treatment.</span>
  <a slot="terms" href="/terms" target="_blank" rel="noopener">Our terms</a>
  <span slot="footer">Questions? Call our front desk.</span>
</nileo-booking>
```

- Languages are Spanish (default) and English. Set optional `service-id` or `staff-id` from the catalog to narrow the selection. Changing either filter or the instance resets the flow.
- CSS variables use the `--nileo-` prefix with `accent`, `on-accent`, `surface`, `text`, `muted`, `border`, `tint`, `font`, `heading-font`, `radius`, `width`, `shadow`, `error` and `error-bg`. Check contrast after customizing.
- Style parts include `panel`, `header`, `heading`, `progress`, `services`, `service`, `price`, `slots`, `time`, `input`, `date`, `code`, `group`, `choice`, `summary`, `primary` and `error`.
- Listen for `nileo-step` with `{step}`, `nileo-error` with `{code}` and `nileo-booking` with `{id, state, startsAt}` in `event.detail`. Events can repeat. Never use DOM events to fulfill an order.
- Use `<nileo-choices label="Professional">` separately by setting its `options` property to an array of `{value, label, detail?, disabled?}`. Set `value` to select an option and read `event.detail.value` on `nileo-change`.

## Build your own UI

```ts
import { BookingClient, openPayment } from "@nileo/booking/client";

const api = new BookingClient("https://agenda.example.com");
const { services, staff, timezone, turnstileSiteKey } = await api.catalog();
// Use a local YYYY-MM-DD in the salon's timezone and values selected by the visitor.
const { slots } = await api.slots({ serviceId, staffId, date });
const selection = { serviceId, staffId, startsAt: selectedSlot.startsAt };
const quote = await api.quote(selection);
// runChallenge is your own Turnstile renderer, as described above.
const turnstileToken = turnstileSiteKey ? await runChallenge(turnstileSiteKey, "nileo_booking") : undefined;
const { challengeId } = await api.requestCode({ name, email, locale: "en", turnstileToken });
await api.verifyCode({ challengeId, code });

// Show the totals, due amount, approval and policy. Require explicit acceptance.
const request = { ...selection, review: quote.review, requestId: crypto.randomUUID(),
  accepted: checkbox.checked, method: selectedMethod };
const booking = await api.book(request);
if (booking.form) {
  const form = booking.form;
  payButton.onclick = () => openPayment(form);
}
// On return or when the visitor asks to refresh:
const latest = await api.status(booking.id);
```

Supply the UI values above from your own controls. Use one client per flow and call `clear()` when finished. Methods accept an optional final AbortSignal. Handle `BookingError.code` and `.status`. On an ambiguous failure retry the **identical request**, including its UUID. A changed price or slot requires a fresh selection, quote and consent. The client keeps its 30-minute origin-bound token in memory. Keep the original tab open during payment. After a reload, verify the same email again to check a known booking ID. Do not log codes, tokens or hosted payment forms.

## What customers can book

- One fixed-price or free service per booking. Add-ons, variable prices and services requiring intake forms are excluded. The quote reflects the professional and time. Amounts are integer cents.
- Only offer `quote.methods`. Cash is settled at the venue. For eligible EUR bookings Nileo can offer hosted card payment through Stripe, Redsys or Addon Payments, and Bizum where enabled. Online payment collects the total or the required deposit. A required deposit removes cash. An incompatible gateway or approval policy cannot bypass a required deposit.
- Results can be `approval`, `confirmed`, `payment`, `paid`, `failed` or `cancelled`. A confirmed cash appointment does not imply payment. A paid deposit can leave a balance. Only Nileo's server-confirmed status establishes payment. A return page alone proves nothing.

## Deployment checks

CORS limits browser access. Any script on a trusted storefront can interact with the component. Use trusted origins, protect them against script injection and keep credentials on the Nileo server. Allow the Nileo web origin in CSP `connect-src` and the selected bank's form destination in `form-action`. Permit the provider tab to open on a user click. Preserve Origin, Authorization, OPTIONS and Vary at proxies and bypass caching for the booking API. Do not enable credentialed CORS.

With local PostgreSQL and Valkey, Chromium installed for Playwright and Node/npm on PATH, run `bun run --cwd apps/web e2e:booking-elements` from the repository root. This builds the web proxy, packs and installs a clean consumer, checks TypeScript and runs desktop and mobile Chromium. The mailbox and bank are local test doubles.
