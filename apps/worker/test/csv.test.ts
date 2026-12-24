import { Database } from "bun:sqlite";
import { test, expect, afterEach } from "bun:test";
import { csvStream } from "../src/csv";
import { installState, purgeExpired } from "../src/state";
import { bunStorage } from "../src/transfer/local";

const db = new Database(":memory:", { strict: true });
const { sql } = bunStorage(db);
installState(sql);
const stream = csvStream(sql);
const count = () => db.query("SELECT count(*) FROM _nileo_csv").values()[0]?.[0];
afterEach(() => {
  db.exec("DELETE FROM _nileo_csv");
});

test("downloads return exact slices across chunk boundaries and leave no stored data", async () => {
  const part = new Uint8Array(512 * 1024 + 7);
  part[0] = 100;
  part[part.length - 1] = 200;
  const result = stream(async (write) => {
    await write(Buffer.from("skip-HEADER").subarray(5));
    await write(part);
  });
  const reader = result.getReader();
  const bytes = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    expect(value.byteLength).toBeLessThanOrEqual(256 * 1024);
    bytes.push(value);
  }
  expect(Buffer.concat(bytes).equals(Buffer.concat([Buffer.from("HEADER"), part]))).toBe(true);
  expect(count()).toBe(0);
});

test("failure releases stored chunks before returning an error", async () => {
  const broken = stream(async (write) => {
    await write(new Uint8Array(42));
    throw new Error("producer failed");
  });
  await expect(broken.getReader().read()).rejects.toThrow("producer failed");
  expect(count()).toBe(0);
});

test("cancelling while the export is running cannot leak later rows", async () => {
  const resume = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const pending = stream(async (write) => {
    try {
      await write(new Uint8Array(1024));
      await resume.promise;
      await write(new Uint8Array(1024));
    } finally {
      finished.resolve();
    }
  });
  await pending.cancel();
  resume.resolve();
  await finished.promise;
  expect(count()).toBe(0);
});

test("expiry sweeps bound the number of large chunks removed by one request", () => {
  for (let i = 0; i < 36; i++) sql.exec("INSERT INTO _nileo_csv VALUES('stale', ?, 5, X'01')", i);
  sql.exec("INSERT INTO _nileo_csv VALUES('live',0,10,X'02')");
  purgeExpired(sql, 5);
  expect(count()).toBe(5);
  purgeExpired(sql, 6);
  expect(count()).toBe(1);
});
