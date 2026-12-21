import {
  PermanentProviderError,
  type SendResult,
  type SmsMessage,
  type SmsProvider,
  TransientProviderError,
  UnknownDeliveryError,
} from "./types";

export interface TwilioOptions {
  accountSid: string;
  authToken: string;
  /** Sender number (E.164) or a messaging service sid (`MG...`). */
  from: string;
  /** Override for tests; defaults to Twilio's API. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

/**
 * Twilio Programmable Messaging over plain HTTP (no SDK). Disabled unless
 * NOTIFY_SMS_PROVIDER=twilio. The Messages API has no idempotency key.
 */
export function createTwilioProvider(options: TwilioOptions): SmsProvider {
  const base = (options.baseUrl ?? "https://api.twilio.com").replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const auth = `Basic ${Buffer.from(`${options.accountSid}:${options.authToken}`).toString("base64")}`;
  return {
    requiresDispatchMarker: true,
    async send(message: SmsMessage): Promise<SendResult> {
      const form = new URLSearchParams({ To: message.to, Body: message.body });
      form.set(options.from.startsWith("MG") ? "MessagingServiceSid" : "From", options.from);
      let response: Response;
      try {
        response = await doFetch(
          `${base}/2010-04-01/Accounts/${encodeURIComponent(options.accountSid)}/Messages.json`,
          {
            method: "POST",
            headers: {
              Authorization: auth,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: form,
            signal: AbortSignal.timeout(15_000),
          },
        );
      } catch {
        throw new UnknownDeliveryError("twilio_connection_failed");
      }
      if (response.ok) {
        const body = (await response.json()) as { sid?: string };
        if (!body.sid) throw new UnknownDeliveryError("twilio_confirmation_unreadable");
        return { messageId: body.sid };
      }
      await response.body?.cancel().catch(() => {});
      if (response.status >= 500)
        throw new UnknownDeliveryError(`twilio_temporary_${response.status}`);
      if (response.status === 429)
        throw new TransientProviderError(`twilio_temporary_${response.status}`);
      throw new PermanentProviderError(`twilio_rejected_${response.status}`);
    },
  };
}
