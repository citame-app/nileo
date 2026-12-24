import { expect, test } from "bun:test";
import { createScheduler, type Deadline, type Job } from "./scheduler";
import { testStorage } from "./test-storage";

test("idle salons sleep, changes move the alarm both ways and cancellation clears it", async () => {
  const salon = testStorage();
  const deadlines = new Map<string, Deadline>();
  const handled: string[] = [];
  const job = (name: string): Job => ({
    next: () => deadlines.get(name) ?? null,
    async run() {
      handled.push(name);
    },
  });
  const create = () =>
    createScheduler(salon.storage, { first: job("first"), last: job("last") }, salon.now);
  const scheduler = create();
  expect(await scheduler.schedule()).toBeNull();
  const later = { key: "last", at: salon.now() + 600_000 };
  deadlines.set("last", later);
  expect(await scheduler.schedule()).toBe(later.at);
  const first = { key: "new", at: salon.now() + 123 };
  deadlines.set("first", first);
  expect(await scheduler.schedule()).toBe(first.at);
  deadlines.delete("first");
  expect(await scheduler.schedule()).toBe(later.at);
  deadlines.set("first", first);
  await scheduler.schedule();
  await scheduler.alarm();
  expect(handled).toEqual([]);
  salon.fire();
  await create().alarm();
  await create().alarm();
  expect(handled).toEqual(["first"]);
  expect(salon.next()).toBe(later.at);
  deadlines.delete("last");
  await scheduler.schedule();
  expect(salon.next()).toBeNull();
});

test("a write interrupted after commit is discovered without another HTTP request", async () => {
  const salon = testStorage();
  const sent: string[] = [];
  let pending: Deadline | null = null;
  const jobs = {
    receipt: {
      next: () => pending,
      async run() {
        sent.push("receipt");
        pending = null;
      },
    },
  };
  const scheduler = createScheduler(salon.storage, jobs, salon.now);
  await scheduler.beforeWrite();
  await scheduler.beforeWrite();
  await scheduler.schedule();
  expect(salon.next()).toBeGreaterThan(salon.now());
  pending = { key: "receipt", at: salon.now() };
  salon.fire();
  await createScheduler(salon.storage, jobs, salon.now).alarm();
  expect(sent).toEqual(["receipt"]);
  expect(salon.next()).toBeNull();
});

test("a live claim survives another alarm, an expired one is reclaimed and fences a late failure", async () => {
  const salon = testStorage();
  let calls = 0;
  let finish!: () => void;
  let claimed!: () => void;
  const started = new Promise<void>((resolve) => (claimed = resolve));
  const paused = new Promise<void>((resolve) => (finish = resolve));
  const create = () =>
    createScheduler(
      salon.storage,
      {
        hold: {
          next: () => ({ key: "v1", at: 0 }),
          async run() {
            if (++calls > 1) return;
            claimed();
            await paused;
            throw new Error("stale worker");
          },
        },
      },
      salon.now,
    );
  const first = create().alarm();
  await started;
  expect(salon.next()).toBeGreaterThan(salon.now());
  await create().alarm();
  expect(calls).toBe(1);
  salon.fire();
  await create().alarm();
  expect(calls).toBe(2);
  finish();
  await first;
  await create().alarm();
  expect(calls).toBe(2);
  expect(salon.next()).toBeNull();
});

test("one failed job backs off across restarts without suppressing new work or other jobs", async () => {
  const salon = testStorage();
  const other = testStorage();
  const calls: string[] = [];
  let generation = "A";
  const jobs = {
    mail: {
      next: () => ({ key: generation, at: 0 }),
      async run() {
        calls.push(generation);
        if (generation === "A") throw new Error("provider unavailable");
      },
    },
    expiry: {
      next: () => ({ key: "hold", at: 0 }),
      async run() {
        calls.push("hold");
      },
    },
  };
  const create = () => createScheduler(salon.storage, jobs, salon.now);
  await create().schedule();
  const delays: number[] = [];
  for (let i = 0; i < 10 && salon.next() !== null; i++) {
    salon.fire();
    await create().alarm();
    const wake = salon.next();
    if (wake !== null) delays.push(wake - salon.now());
    await create().schedule();
  }
  expect(delays).toEqual([15_000, 60_000, 300_000, 1_800_000]);
  expect(calls).toEqual(["A", "hold", "A", "A", "A", "A"]);
  expect(salon.next()).toBeNull();
  generation = "B";
  await create().alarm();
  await createScheduler(other.storage, jobs, other.now).alarm();
  expect(calls.slice(6)).toEqual(["B", "B", "hold"]);
  expect(other.next()).toBeNull();
});

test("a lost response after a durable domain change does not replay the old event", async () => {
  const salon = testStorage();
  let key = "first";
  const calls: string[] = [];
  const jobs = {
    queue: {
      next: () => ({ key, at: 0 }),
      async run() {
        calls.push(key);
        if (key === "first") {
          key = "second";
          throw new Error("interrupted");
        }
      },
    },
  };
  await createScheduler(salon.storage, jobs, salon.now).alarm();
  salon.fire();
  await createScheduler(salon.storage, jobs, salon.now).alarm();
  expect(calls).toEqual(["first", "second"]);
  expect(salon.next()).toBeNull();
});

test("a bounded alarm pass leaves overdue batches scheduled", async () => {
  const salon = testStorage();
  const completed = new Set<number>();
  const jobs = Object.fromEntries(
    Array.from({ length: 10 }, (_, id) => [
      String(id),
      {
        next: () => ({ key: String(id), at: 0 }),
        async run() {
          completed.add(id);
        },
      },
    ]),
  );
  const scheduler = createScheduler(salon.storage, jobs, salon.now);
  await Promise.all([scheduler.alarm(), scheduler.alarm()]);
  expect(completed.size).toBe(6);
  expect(salon.next()).toBe(salon.now());
  salon.fire();
  await scheduler.alarm();
  expect(completed.size).toBe(10);
  expect(salon.next()).toBeNull();
});

test("repeated crashes exhaust the same durable attempt budget", async () => {
  const salon = testStorage();
  const stalled = Promise.withResolvers<void>();
  const alarms: Promise<void>[] = [];
  let attempts = 0;
  for (let i = 0; i < 5; i++) {
    const claimed = Promise.withResolvers<void>();
    const jobs = {
      offline: {
        next: () => ({ key: "pending", at: 0 }),
        async run() {
          attempts++;
          claimed.resolve();
          await stalled.promise;
        },
      },
    };
    const scheduler = createScheduler(salon.storage, jobs, salon.now);
    alarms.push(scheduler.alarm());
    await claimed.promise;
    salon.fire();
    if (i === 4) await createScheduler(salon.storage, jobs, salon.now).alarm();
  }
  stalled.resolve();
  await Promise.all(alarms);
  expect(attempts).toBe(5);
  expect(salon.next()).toBeNull();
});

test("opting a previously exhausted job into recovery wakes its pending record", async () => {
  const salon = testStorage();
  let delivered = 0;
  const next = () => ({ key: "pending", at: 0 });
  const previous = createScheduler(
    salon.storage,
    {
      invoice: {
        next,
        async run() {
          throw Error("offline");
        },
      },
    },
    salon.now,
  );
  await previous.schedule();
  for (let i = 0; i < 5; i++) {
    salon.fire();
    await previous.alarm();
  }
  expect(salon.next()).toBeNull();
  const current = createScheduler(
    salon.storage,
    {
      invoice: {
        next,
        repeatAfterMs: 3_600_000,
        async run() {
          delivered++;
        },
      },
    },
    salon.now,
  );
  expect(await current.schedule()).toBe(salon.now());
  salon.fire();
  await current.alarm();
  await current.alarm();
  expect(delivered).toBe(1);
  expect(salon.next()).toBeNull();
});

test("exhausted maintenance retries defer one interval and start a fresh run", async () => {
  const salon = testStorage();
  const interval = 86_400_000;
  let calls = 0;
  const jobs = {
    sweep: {
      repeatAfterMs: interval,
      next: (last: number | null) => ({
        key: String(last),
        at: last === null ? 0 : last + interval,
      }),
      async run() {
        calls++;
        if (calls <= 5) throw Error("offline");
      },
    },
  };
  const create = () => createScheduler(salon.storage, jobs, salon.now);
  await create().schedule();
  for (let i = 0; i < 5; i++) {
    salon.fire();
    await create().alarm();
  }
  expect(salon.next()).toBe(salon.now() + interval);
  await create().alarm();
  expect(calls).toBe(5);
  salon.fire();
  await create().alarm();
  expect(calls).toBe(6);
  expect(salon.next()).toBe(salon.now() + interval);
});

test("continuously overdue batches cannot starve the next handler across restarts", async () => {
  const salon = testStorage();
  const calls: number[] = [];
  const jobs = Object.fromEntries(
    Array.from({ length: 10 }, (_, id) => [
      String(id),
      {
        next: () => ({ key: String(calls.length), at: id }),
        async run() {
          calls.push(id);
        },
      },
    ]),
  );
  for (let i = 0; i < 2; i++) {
    await createScheduler(salon.storage, jobs, salon.now).alarm();
    salon.fire();
  }
  expect(new Set(calls).size).toBe(10);
});
