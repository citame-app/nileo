import type { Database } from "@sob/db";
import type { NotificationConfig } from "../config";
import type { AuthEmailKind } from "../notifications/auth-emails";
import type { EmailProvider } from "../notifications/providers/types";
import type { Locale } from "../notifications/templates";
import type { Logger } from "../observability/logger";
import { createAccountEmailWorker, enqueueAccountEmail } from "./outbox";

export interface AuthMailRequest {
  kind: AuthEmailKind;
  to: string;
  url: string;
  locale: Locale;
  expiresInMinutes: number;
  idempotencyKey: string;
  details?: string[];
  /** One-time code for `sign_in_code`; stored only inside the encrypted rendered message. */
  code?: string;
}

export interface AuthMailer {
  readonly enabled: boolean;
  notifyQueued(): void;
  /** Resolves after durable enqueue; delivery never delays the HTTP response. */
  send(request: AuthMailRequest): Promise<void>;
  flush(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

export function createAuthMailer(deps: {
  provider: EmailProvider | null;
  externalDelivery?: boolean;
  db: Database;
  secret: string;
  config: NotificationConfig;
  logger: Logger;
}): AuthMailer {
  const worker = createAccountEmailWorker(deps);
  let stopped = false;
  let again = false;
  let delivery: Promise<void> | undefined;
  const kick = () => {
    if (deps.externalDelivery) return;
    again = true;
    delivery ??= (async () => {
      while (again) {
        again = false;
        await worker.runOnce();
      }
    })()
      .catch(() => {
        // Never log provider exceptions: they may contain recipient addresses or action links.
        deps.logger.error("account email poll failed; durable jobs will be retried");
      })
      .finally(() => {
        delivery = undefined;
      });
    return delivery;
  };
  const flush = async () => {
    await delivery;
    while (await worker.runOnce()) {
      /* Drain due batches, leaving delayed retries persisted. */
    }
  };
  return {
    enabled: deps.provider !== null,
    notifyQueued() {
      if (deps.provider && !stopped) void kick();
    },
    async send(request) {
      if (!deps.provider) {
        deps.logger.warn("account email not sent: no email provider is configured");
        return;
      }
      const result = await enqueueAccountEmail(deps.db, deps.secret, request);
      deps.logger.info("account email enqueue", { kind: request.kind, result });
      if (result === "queued" && !stopped) void kick();
    },
    flush,
    start() {
      if (!deps.externalDelivery && deps.provider && !stopped) worker.start();
    },
    async stop() {
      stopped = true;
      await worker.stop();
      if (!deps.externalDelivery) await flush();
      await deps.provider?.close?.();
    },
  };
}
