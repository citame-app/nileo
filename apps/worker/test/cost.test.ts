import { expect, test } from "bun:test";
import { estimate } from "../scripts/cost";

const monthly = {
  salons: 10,
  workerRequests: 10_000_000,
  workerCpuMs: 30_000_000,
  durableRequests: 1_000_000,
  durableGbSeconds: 400_000,
  rowsRead: 25_000_000_000,
  rowsWritten: 50_000_000,
  storageGbMonths: 5,
  imageTransformations: 5_000,
};

test("the paid plan and included usage are shared by all salons", () => {
  expect(estimate(monthly)).toMatchObject({ accountUsd: 5, meanSalonUsd: 0.5 });
  expect(estimate({ ...monthly, salons: 1 })).toMatchObject({ accountUsd: 5, meanSalonUsd: 5 });
});

test("15 million requests at 7 CPU ms each reproduce the Workers pricing example", () => {
  expect(
    estimate({ ...monthly, workerRequests: 15_000_000, workerCpuMs: 105_000_000 }),
  ).toMatchObject({ accountUsd: 8, meanSalonUsd: 0.8 });
});

test("Durable Object overages round up only after subtracting the account allowance", () => {
  const result = estimate({
    ...monthly,
    durableRequests: 1_000_001,
    durableGbSeconds: 900_000,
    rowsRead: 25_000_000_001,
    rowsWritten: 51_000_001,
    storageGbMonths: 5.2,
    imageTransformations: 6_000,
  });
  expect(result.accountUsd).toBeCloseTo(5 + 0.15 + 12.5 + 0.001 + 2 + 0.2 + 0.5, 6);
  expect(result.meanSalonUsd).toBeCloseTo(result.accountUsd / 10, 6);
});

test("incomplete or impossible totals never produce a plausible estimate", () => {
  for (const patch of [
    { salons: 0 },
    { salons: 1.5 },
    { durableRequests: -1 },
    { rowsRead: null },
    { storageGbMonths: Infinity },
    { workerCpuMs: undefined },
    { storageBytes: 2 },
  ])
    expect(() => estimate({ ...monthly, ...patch })).toThrow();
});
