import { check } from "./format";
import type { Sql } from "./sqlite";

export const deliveryInProgress = `
  SELECT 1 WHERE
    EXISTS (SELECT 1 FROM account_email_outbox WHERE status='processing') OR
    EXISTS (SELECT 1 FROM marketing_delivery WHERE status='processing') OR
    EXISTS (SELECT 1 FROM push_job WHERE status='processing') OR
    EXISTS (SELECT 1 FROM reminder WHERE status='processing' OR
      (status='pending' AND (whatsapp_dispatch_at IS NOT NULL OR last_error='delivery_unknown'))) OR
    EXISTS (SELECT 1 FROM chain_stock_shipment WHERE status='sending')`;

export function checkWorkerDeliveries(sql: Sql) {
  const tables = new Set(
    Array.from(
      sql.exec(`SELECT name FROM sqlite_master WHERE type='table'
        AND name IN ('_nileo_cloud_retry','_nileo_account_dispatch','_nileo_jobs')`),
      (row) => row.name,
    ),
  );
  if (tables.has("_nileo_cloud_retry")) {
    const [retry] = sql.exec(`
      SELECT 1 FROM _nileo_cloud_retry r
      JOIN cloud_visit v ON v.appointment_id=r.id
      JOIN appointment a ON a.id=v.appointment_id
      JOIN integration_api_key k ON k.id=v.key_id
      WHERE k.cloud AND k.revoked_at IS NULL AND r.version>v.delivered
        AND r.version=coalesce(
          (SELECT sum(part.version) FROM appointment_visit_part vp
           JOIN appointment part ON part.id=vp.appointment_id WHERE vp.visit_id=a.id), a.version)
      LIMIT 1`);
    check(!retry, "cloud_delivery_unresolved");
  }
  if (tables.has("_nileo_account_dispatch")) {
    const [dispatch] = sql.exec(`
      SELECT 1 FROM _nileo_account_dispatch d JOIN account_email_outbox m ON m.id=d.id
      WHERE m.status IN ('pending','processing') LIMIT 1`);
    check(!dispatch, "account_delivery_unresolved");
  }
  if (tables.has("_nileo_jobs")) {
    const [lease] = sql.exec(
      "SELECT 1 FROM _nileo_jobs WHERE phase='running' AND wake_at>? LIMIT 1",
      Date.now(),
    );
    check(!lease, "delivery_in_progress");
  }
  const [claimed] = sql.exec(deliveryInProgress);
  check(!claimed, "delivery_in_progress");
}
