import nodemailer from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import {
  type EmailMessage,
  type EmailProvider,
  PermanentProviderError,
  type SendResult,
  TransientProviderError,
  UnknownDeliveryError,
} from "./types";

/** SMTP codes: 5xx is a verdict about the message or recipient, 4xx is a temporary rejection. */
function classify(error: unknown): Error {
  const { responseCode, code, syscall, timeoutType } =
    (error as {
      responseCode?: number;
      code?: string;
      syscall?: string;
      timeoutType?: string;
    } | null) ?? {};
  if (code === "EAUTH") return new PermanentProviderError("smtp_authentication_failed");
  if (responseCode && responseCode >= 500 && responseCode <= 599) {
    return new PermanentProviderError(`smtp_rejected_${responseCode}`);
  }
  if (responseCode && responseCode >= 400 && responseCode <= 499) {
    return new TransientProviderError(`smtp_temporary_${responseCode}`);
  }
  if (
    code === "EDNS" ||
    syscall === "connect" ||
    timeoutType === "CONNECT_TIMEOUT" ||
    timeoutType === "GREETING_TIMEOUT" ||
    timeoutType === "UPGRADE_TIMEOUT"
  )
    return new TransientProviderError("smtp_delivery_failed");
  return new UnknownDeliveryError("smtp_delivery_failed");
}

/**
 * Network timeouts. Without them a server that accepts the connection and then goes quiet would
 * hold a worker (and its job lease) indefinitely. Their sum stays well under the 120 s job lease.
 */
export const SMTP_TIMEOUTS = { connectionMs: 10_000, greetingMs: 10_000, socketMs: 30_000 };

type SmtpConnection = { url: string } | { connection: SMTPTransport.Options };

function smtpConnectionUrl(input?: string) {
  if (!input) return input;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Invalid SMTP connection URL");
  }
  // Nodemailer applies URL query options after the transport options.
  url.searchParams.delete("maxRequeues");
  url.searchParams.delete("url");
  return url.href;
}

/**
 * SMTP through nodemailer. SMTP has no idempotency key: the deterministic `Message-ID` lets a
 * receiving server or the operator identify a message after a lost response.
 */
export function createSmtpProvider(
  options: { from: string; timeouts?: typeof SMTP_TIMEOUTS } & SmtpConnection,
): EmailProvider {
  const timeouts = options.timeouts ?? SMTP_TIMEOUTS;
  const connection = "url" in options ? { url: options.url } : options.connection;
  const transport = nodemailer.createTransport({
    ...connection,
    url: smtpConnectionUrl(connection.url),
    pool: true,
    maxConnections: 2,
    // Let Citame record the failed attempt before performing a retry.
    maxRequeues: 0,
    connectionTimeout: timeouts.connectionMs,
    greetingTimeout: timeouts.greetingMs,
    socketTimeout: timeouts.socketMs,
  });
  const domain = options.from.match(/@([^>\s]+)>?\s*$/)?.[1] ?? "localhost";
  return {
    requiresDispatchMarker: true,
    async send(message: EmailMessage): Promise<SendResult> {
      try {
        const info = await transport.sendMail({
          from: options.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
          messageId: `<${message.idempotencyKey}@${domain}>`,
          headers: message.headers,
          attachments: [
            ...(message.ics
              ? [
                  {
                    filename: "invite.ics",
                    content: message.ics,
                    contentType: "text/calendar; charset=utf-8; method=PUBLISH",
                  },
                ]
              : []),
            ...(message.inlineJpeg
              ? [
                  {
                    filename: "campaign-header.jpg",
                    content: Buffer.from(message.inlineJpeg.imageBase64, "base64"),
                    contentType: "image/jpeg",
                    cid: message.inlineJpeg.cid,
                  },
                ]
              : []),
          ],
        });
        return { messageId: info.messageId };
      } catch (error) {
        throw classify(error);
      }
    },
    async close() {
      transport.close();
    },
  };
}
