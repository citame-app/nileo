import { DESKTOP_CLIENT_ID } from "@sob/contracts";
import type { StreamAccess, SyncHub } from "../../api/src/modules/sync/hub";
import { DomainError } from "../../api/src/errors";
import { timestamp } from "./database/time";

export function salonHub(ctx: DurableObjectState, generation: string): SyncHub {
  const listeners = new Map<(seq: number) => void, () => void>();
  const sql = ctx.storage.sql;
  function active(access: StreamAccess) {
    if ("device" in access) {
      const { deviceId, userId, expiresAt } = access.device;
      return (
        Date.now() < expiresAt &&
        sql
          .exec(
            `SELECT 1 FROM desktop_device d JOIN user u ON u.id = d.user_id
           JOIN oauth_consent g ON g.id = d.grant_id
           JOIN oauth_client c ON c.client_id = g.client_id
         WHERE d.id = ? AND d.user_id = ? AND d.revoked_at IS NULL
           AND c.client_id = ? AND c.disabled IS NOT TRUE AND u.role IN ('owner', 'staff')`,
            deviceId,
            userId,
            DESKTOP_CLIENT_ID,
          )
          .toArray().length > 0
      );
    }
    return (
      sql
        .exec(
          `SELECT 1 FROM session s JOIN user u ON u.id = s.user_id
       WHERE s.id = ? AND s.expires_at > ? AND u.role IN ('owner', 'staff')`,
          access.session,
          timestamp(new Date()),
        )
        .toArray().length > 0
    );
  }
  return {
    checkHeadOnHeartbeat: true,
    active,
    async subscribe(listener, onShutdown) {
      listeners.set(listener, onShutdown);
      return () => {
        listeners.delete(listener);
      };
    },
    upgrade(access) {
      if (!active(access)) throw new DomainError("unauthorized", "Session expired");
      const { 0: client, 1: server } = new WebSocketPair();
      const seq = sql.exec("SELECT COALESCE(MAX(seq),0) AS head FROM sync_change").one().head;
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ ...access, generation, seq });
      server.send(JSON.stringify({ seq, generation }));
      const headers = new Headers();
      if ("device" in access) headers.set("x-nileo-expires-at", String(access.device.expiresAt));
      return new Response(null, { status: 101, webSocket: client, headers });
    },
    async publish(seq) {
      for (const listener of listeners.keys()) listener(seq);
      for (const ws of ctx.getWebSockets()) {
        try {
          const last = ws.deserializeAttachment();
          if (last?.generation !== generation || !active(last)) {
            ws.close(1008, "Sign in again");
          } else if (seq > last.seq) {
            ws.send(JSON.stringify({ seq, generation }));
            ws.serializeAttachment({ ...last, seq });
          }
        } catch {
          ws.close(1011, "Reconnect");
        }
      }
    },
    async close() {
      for (const end of listeners.values()) end();
      listeners.clear();
      for (const ws of ctx.getWebSockets()) ws.close(1001, "Restart");
    },
  };
}
