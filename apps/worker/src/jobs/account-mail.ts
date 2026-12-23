import {
  type EmailProvider,
  PermanentProviderError,
  TransientProviderError,
  UnknownDeliveryError,
} from "../../../api/src/notifications/providers/types";
import type { JobStorage } from "./scheduler";

/** A provider without idempotency keys may accept mail before the worker records its reply. */
export function accountProvider(
  sql: JobStorage["sql"],
  provider: EmailProvider,
  workerId: string,
): EmailProvider {
  sql.exec(`CREATE TABLE IF NOT EXISTS _nileo_account_dispatch (
    id TEXT PRIMARY KEY REFERENCES account_email_outbox(id) ON DELETE CASCADE
  )`);
  return {
    async send(message) {
      const id = message.idempotencyKey.replace(/^account-email-/, "");
      if (!provider.requiresDispatchMarker) {
        // A previous provider may already have accepted this message before a restart.
        const [dispatched] = sql
          .exec("SELECT id FROM _nileo_account_dispatch WHERE id=?", id)
          .toArray();
        if (dispatched) throw new PermanentProviderError("delivery_unknown");
        return provider.send(message);
      }
      const marker = sql
        .exec(
          `INSERT INTO _nileo_account_dispatch(id)
         SELECT id FROM account_email_outbox WHERE id=? AND status='processing' AND locked_by=?
         ON CONFLICT(id) DO NOTHING RETURNING id`,
          id,
          workerId,
        )
        .toArray();
      if (!marker.length) throw new PermanentProviderError("delivery_unknown");
      try {
        return await provider.send(message);
      } catch (error) {
        if (error instanceof TransientProviderError && !(error instanceof UnknownDeliveryError)) {
          sql.exec("DELETE FROM _nileo_account_dispatch WHERE id=?", id);
          throw error;
        }
        throw new PermanentProviderError("delivery_unknown");
      }
    },
  };
}
