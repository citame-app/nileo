import { Database } from "bun:sqlite";
import { describe, test, expect } from "bun:test";
import { installState, sqliteState, purgeExpired } from "../src/state";

function salon() {
  const db = new Database(":memory:", { strict: true });
  const sql = {
    exec: (query: string, ...params: (string | number | null)[]) =>
      db.query<Record<string, unknown>, typeof params>(query).all(...params),
  };
  let clock = 0;
  installState(sql);
  return {
    state: sqliteState(sql, () => clock),
    advance(ms: number) {
      clock += ms;
    },
    clean() {
      purgeExpired(sql, clock);
    },
    db,
  };
}
describe("temporary state of a single salon", () => {
  test("a ticket has one consumer and a nonce has one owner until expiry", async () => {
    const { state, advance, db } = salon();
    await state.set("ticket", "user", 5);
    const consume = () => state.getAndDelete("ticket");
    expect((await Promise.all(Array.from({ length: 100 }, consume))).filter(Boolean)).toEqual([
      "user",
    ]);
    const claim = () => state.claim("nonce", 3);
    expect((await Promise.all(Array.from({ length: 100 }, claim))).filter(Boolean)).toHaveLength(1);
    advance(3000);
    expect(await claim()).toBe(true);
    db.close();
  });
  test("increments keep the first expiry even without a sweep", async () => {
    const { state, advance, db } = salon();
    expect(await state.increment("rate", 3)).toBe(1);
    advance(2999);
    expect(await state.increment("rate", 3)).toBe(2);
    advance(1);
    expect(await state.increment("rate", 3)).toBe(1);
    db.close();
  });
  test("session expiry, cleanup and deletion stay local to the salon", async () => {
    const a = salon(),
      b = salon();
    await a.state.set("session", "A", 10);
    await a.state.set("permanent", "value");
    await b.state.set("session", "B");
    a.advance(10000);
    expect(await a.state.get("session")).toBeNull();
    a.clean();
    expect(a.db.query("SELECT count(*) AS n FROM _nileo_state").get()).toEqual({ n: 1 });
    expect(await a.state.get("permanent")).toBe("value");
    await a.state.delete("permanent");
    expect(await a.state.get("permanent")).toBeNull();
    expect(await b.state.get("session")).toBe("B");
    a.db.close();
    b.db.close();
  });
});
