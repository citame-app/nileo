export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Calendar entry, attached as `invite.ics`. */
  ics?: string;
  inlineJpeg?: { cid: string; imageBase64: string };
  headers?: Record<string, string>;
  /** Stable per reminder row: providers that support it use it to drop duplicate sends. */
  idempotencyKey: string;
}

export interface SmsMessage {
  to: string;
  body: string;
  idempotencyKey: string;
}

export interface SendResult {
  messageId: string;
}

export class TransientProviderError extends Error {
  override name = "TransientProviderError";
}

/** Retrying cannot help: invalid recipient, rejected content, bad credentials. */
export class PermanentProviderError extends Error {
  override name = "PermanentProviderError";
}

export class UnknownDeliveryError extends TransientProviderError {
  override name = "UnknownDeliveryError";
}

export interface EmailProvider {
  requiresDispatchMarker?: boolean;
  send(message: EmailMessage): Promise<SendResult>;
  close?(): Promise<void>;
}

export interface SmsProvider {
  requiresDispatchMarker?: boolean;
  send(message: SmsMessage): Promise<SendResult>;
  close?(): Promise<void>;
}
