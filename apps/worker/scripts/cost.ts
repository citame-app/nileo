import { z } from "zod";

const count = z.int().nonnegative();
const usage = z.strictObject({
  salons: z.int().positive(),
  workerRequests: count,
  workerCpuMs: z.number().nonnegative(),
  durableRequests: count,
  durableGbSeconds: z.number().nonnegative(),
  rowsRead: count,
  rowsWritten: count,
  storageGbMonths: z.number().nonnegative(),
  imageTransformations: count,
});

const million = 1_000_000;
const extra = (quantity: number, included: number) => Math.max(0, quantity - included);
const units = (quantity: number, included: number, unit = million) =>
  Math.ceil(extra(quantity, included) / unit);
const usd = (n: number) => Number(n.toFixed(6));

// Monthly totals before allowances, for one Workers Paid account. Sources in docs/cloudflare-workers.md.
export function estimate(input: unknown) {
  const u = usage.parse(input);
  const charges = {
    plan: 5,
    workerRequests: (extra(u.workerRequests, 10 * million) / million) * 0.3,
    workerCpu: (extra(u.workerCpuMs, 30 * million) / million) * 0.02,
    durableRequests: units(u.durableRequests, million) * 0.15,
    durableDuration: units(u.durableGbSeconds, 400_000) * 12.5,
    rowsRead: units(u.rowsRead, 25_000 * million) * 0.001,
    rowsWritten: units(u.rowsWritten, 50 * million),
    storage: units(u.storageGbMonths, 5, 1) * 0.2,
    images: units(u.imageTransformations, 5_000, 1_000) * 0.5,
  };
  const total = Object.values(charges).reduce((sum, amount) => sum + amount, 0);
  return {
    salons: u.salons,
    chargesUsd: Object.fromEntries(
      Object.entries(charges).map(([name, value]) => [name, usd(value)]),
    ),
    accountUsd: usd(total),
    meanSalonUsd: usd(total / u.salons),
  };
}

if (import.meta.main) {
  try {
    const path = process.argv[2];
    if (!path) throw new Error();
    console.log(JSON.stringify(estimate(await Bun.file(path).json()), null, 2));
  } catch {
    console.error("Expected monthly account totals. See examples/usage.json.");
    process.exitCode = 1;
  }
}
