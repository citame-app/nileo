import type { SyncHub } from "../../api/src/modules/sync/hub";
import { DomainError } from "../../api/src/errors";
import { timestamp } from "./database/time";

export function salonHub(ctx: DurableObjectState, generation: string): SyncHub {
  const listeners = new Map<(seq: number) => void, () => void>();
  const sql = ctx.storage.sql;
  function active(session: string) {
    return (
      sql
        .exec(
          `SELECT 1 FROM session s JOIN user u ON u.id = s.user_id
       WHERE s.id = ? AND s.expires_at > ? AND u.role IN ('owner', 'staff')`,
          session,
          timestamp(new Date()),
        )
        .toArray().length > 0
    );
  }
  return {
    checkHeadOnHeartbeat: true,
    async subscribe(listener, onShutdown) {
      listeners.set(listener, onShutdown);
      return () => {
        listeners.delete(listener);
      };
    },
    upgrade(session) {
      if (!active(session)) throw new DomainError("unauthorized", "Session expired");
      const { 0: client, 1: server } = new WebSocketPair();
      const seq = sql.exec("SELECT COALESCE(MAX(seq),0) AS head FROM sync_change").one().head;
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ session, generation, seq });
      server.send(JSON.stringify({ seq, generation }));
      return new Response(null, { status: 101, webSocket: client });
    },
    async publish(seq) {
      for (const listener of listeners.keys()) listener(seq);
      for (const ws of ctx.getWebSockets()) {
        try {
          const last = ws.deserializeAttachment();
          if (last?.generation !== generation || !active(last.session)) {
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
