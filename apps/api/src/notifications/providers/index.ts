import type { NotificationConfig } from "../../config";
import { createResendProvider } from "./resend";
import { createSmtpProvider } from "./smtp";
import { createTwilioProvider } from "./twilio";
import type { EmailProvider, SmsProvider } from "./types";

export interface Providers {
  /** Null means the channel is disabled: its messages are marked `skipped`. */
  email: EmailProvider | null;
  sms: SmsProvider | null;
}

export function hasEmailProvider(email: NotificationConfig["email"]) {
  return (
    (email.provider === "smtp" && Boolean(email.smtpUrl)) ||
    (email.provider === "resend" && Boolean(email.resendApiKey))
  );
}

export function createEmailProvider(email: NotificationConfig["email"]): EmailProvider | null {
  if (email.provider === "resend" && email.resendApiKey)
    return createResendProvider(email.from, email.resendApiKey);
  if (email.provider === "smtp" && email.smtpUrl)
    return createSmtpProvider({ url: email.smtpUrl, from: email.from });
  return null;
}

export function createProviders(config: NotificationConfig): Providers {
  return {
    email: createEmailProvider(config.email),
    sms:
      config.sms.provider === "twilio" &&
      config.sms.accountSid &&
      config.sms.authToken &&
      config.sms.from
        ? createTwilioProvider({
            accountSid: config.sms.accountSid,
            authToken: config.sms.authToken,
            from: config.sms.from,
          })
        : null,
  };
}
