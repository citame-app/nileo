import { giftCode, giftCodeHash } from "../../../api/src/modules/gift-cards/code";
import { millis, salonZone } from "./deadlines";
import type { JobStorage } from "./scheduler";

type Gift = {
  id: string;
  version: number;
  send_on: string | null;
  code_hash: string;
  code_nonce: string;
};

export function giftQueue(sql: JobStorage["sql"], now: () => number, secret: string) {
  // A reissue or restoring the previous signing key invalidates the exclusion.
  const keyTag = giftCodeHash(giftCode(secret, "nileo-worker", "gift-delivery"));
  sql.exec(`create table if not exists _nileo_gift_hold(
    id text primary key references gift_card(id) on delete cascade,
    code_hash text not null, key_tag text not null)`);
  const pending = (limit: number) =>
    sql
      .exec<Gift>(
        `
    select id,version,send_on,code_hash,code_nonce from gift_card g
    where recipient_email is not null and recipient_notified_at is null and status='active'
      and balance_cents>0 and (expires_at is null or ${millis("expires_at")}>?)
      and not exists(select 1 from _nileo_gift_hold h
        where h.id=g.id and h.code_hash=g.code_hash and h.key_tag=?)
    order by send_on,id limit ?`,
        now(),
        keyTag,
        limit,
      )
      .toArray();
  return {
    next() {
      const [row] = pending(1);
      if (!row) return null;
      const at = row.send_on
        ? Temporal.PlainDate.from(row.send_on).toZonedDateTime(salonZone(sql)).epochMilliseconds
        : 0;
      return { key: JSON.stringify([row.id, at, row.version]), at };
    },
    dueIds() {
      const today = Temporal.Instant.fromEpochMilliseconds(now())
        .toZonedDateTimeISO(salonZone(sql))
        .toPlainDate()
        .toString();
      const ids: string[] = [];
      for (const card of pending(50)) {
        if (card.send_on && card.send_on > today) break;
        if (giftCodeHash(giftCode(secret, card.id, card.code_nonce)) === card.code_hash) {
          ids.push(card.id);
        } else {
          sql.exec(
            "insert or replace into _nileo_gift_hold(id,code_hash,key_tag) values(?,?,?)",
            card.id,
            card.code_hash,
            keyTag,
          );
        }
      }
      return ids;
    },
  };
}
