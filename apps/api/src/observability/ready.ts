import type { Database } from "@sob/db";
import { type StateBackend, pingState } from "../auth/secondary-storage";
import { sql } from "drizzle-orm";

const readinessTimeoutMs = 2000;

export type CheckResult = "ok" | "fail";

export interface ReadyReport {
  status: "ready" | "unavailable";
  checks: { database: CheckResult; valkey: CheckResult };
}

export async function withTimeout<T>(result: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function probeReadiness(
  run: () => Promise<unknown>,
  timeoutMs = readinessTimeoutMs,
): Promise<CheckResult> {
  try {
    await withTimeout(run(), timeoutMs);
    return "ok";
  } catch {
    // The reason is deliberately not returned: /ready may be reachable from outside.
    return "fail";
  }
}

/** Readiness: can this instance serve traffic right now? Liveness (`/health`) never asks. */
export async function checkReady(
  deps: { db: Database; valkey: StateBackend },
  timeoutMs = readinessTimeoutMs,
): Promise<ReadyReport> {
  const [database, valkey] = await Promise.all([
    probeReadiness(() => deps.db.execute(sql`select 1`), timeoutMs),
    probeReadiness(() => pingState(deps.valkey), timeoutMs),
  ]);
  return {
    status: database === "ok" && valkey === "ok" ? "ready" : "unavailable",
    checks: { database, valkey },
  };
}
