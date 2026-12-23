type Binding = string | number | null;

export interface JobStorage {
  sql: {
    exec<Row extends Record<string, Binding>>(
      query: string,
      ...values: Binding[]
    ): { toArray(): Row[] };
  };
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export type Deadline = { key: string; at: number };
export interface Job {
  next(lastSuccess: number | null): Deadline | null;
  run(due: Deadline): Promise<unknown>;
  /** After exhausting one run's budget, wait until the next regular maintenance cycle. */
  repeatAfterMs?: number;
}

type State = {
  name: string;
  event_key: string;
  phase: "running" | "retry" | "dead" | "done";
  attempts: number;
  wake_at: number | null;
  last_success: number | null;
};

const LEASE_MS = 120_000;
export const RETRY_MS = [15_000, 60_000, 300_000, 1_800_000] as const;
const MAX_JOBS = 6;

/** The domain tables own their payloads. One row per handler fences duplicate alarm deliveries. */
export function createScheduler(
  storage: JobStorage,
  jobs: Record<string, Job>,
  now: () => number = Date.now,
) {
  const { sql } = storage;
  sql.exec(`CREATE TABLE IF NOT EXISTS _nileo_jobs (
    name TEXT PRIMARY KEY, event_key TEXT NOT NULL, phase TEXT NOT NULL,
    attempts INTEGER NOT NULL, wake_at INTEGER, lease TEXT, last_success INTEGER
  )`);
  let writers = 0;
  let running: Promise<void> | undefined;

  function candidate(name: string, job: Job, state: State | undefined, time: number) {
    if (state?.phase === "running" && state.wake_at !== null && state.wake_at > time)
      return { name, key: state.event_key, at: state.wake_at, attempts: state.attempts };
    let due: Deadline | null;
    try {
      due = job.next(state?.last_success ?? null);
      if (due && !Number.isSafeInteger(due.at)) throw new Error("Invalid deadline");
    } catch {
      // Bad source data must not prevent unrelated queues from running.
      due = { key: "", at: 0 };
    }
    if (!due) return null;
    if (state?.event_key !== due.key) return { name, ...due, attempts: 0 };
    if (state.phase === "done") return null;
    if (state.phase === "running" && state.attempts > RETRY_MS.length) {
      state.phase = "dead";
      state.wake_at = job.repeatAfterMs ? time + job.repeatAfterMs : null;
      sql.exec(
        "UPDATE _nileo_jobs SET phase='dead', lease=null, wake_at=? WHERE name=?",
        state.wake_at,
        name,
      );
      console.error("salon job exhausted its lease retries", { name });
    }
    if (state.phase === "dead") {
      return state.wake_at === null || !job.repeatAfterMs
        ? null
        : { name, key: due.key, at: Math.max(state.wake_at, due.at), attempts: 0 };
    }
    return {
      name,
      key: due.key,
      at: Math.max(state.wake_at ?? 0, due.at),
      attempts: state.attempts,
    };
  }

  function plan() {
    const time = now();
    const states = new Map(
      sql
        .exec<State>("SELECT * FROM _nileo_jobs")
        .toArray()
        .map((row) => [row.name, row]),
    );
    return Object.entries(jobs)
      .map(([name, job]) => candidate(name, job, states.get(name), time))
      .filter((entry) => entry !== null)
      .sort((a, b) => {
        if (a.at <= time && b.at <= time) {
          // A large backlog must leave room for every other already-due handler.
          const lastA = states.get(a.name)?.last_success ?? -1;
          const lastB = states.get(b.name)?.last_success ?? -1;
          if (lastA !== lastB) return lastA - lastB;
        }
        return a.at - b.at;
      });
  }

  async function armRecovery() {
    const alarm = await storage.getAlarm();
    const recovery = now() + LEASE_MS;
    if (alarm === null || alarm > recovery) await storage.setAlarm(recovery);
  }

  async function rearm() {
    const current = await storage.getAlarm();
    const earliest = plan()[0]?.at;
    const time = now();
    let next = earliest === undefined ? null : Math.max(time, earliest);
    if (writers) next = Math.min(next ?? Infinity, current ?? Infinity, time + LEASE_MS);
    if (current !== next) {
      if (next === null) await storage.deleteAlarm();
      else await storage.setAlarm(next);
    }
    return next;
  }

  async function execute(name: string, job: Job) {
    const [state] = sql.exec<State>("SELECT * FROM _nileo_jobs WHERE name=?", name).toArray();
    const time = now();
    const due = candidate(name, job, state, time);
    if (!due || due.at > time) return;
    const lease = crypto.randomUUID();
    const attempt = due.attempts + 1;
    sql.exec(
      `INSERT INTO _nileo_jobs(name,event_key,phase,attempts,wake_at,lease)
       VALUES(?,?,'running',?,?,?)
       ON CONFLICT(name) DO UPDATE SET event_key=excluded.event_key, phase='running',
         attempts=excluded.attempts, wake_at=excluded.wake_at, lease=excluded.lease`,
      name,
      due.key,
      attempt,
      time + LEASE_MS,
      lease,
    );
    try {
      if (!due.key) throw new Error("Unable to read job deadline");
      await job.run(due);
    } catch {
      const retry = RETRY_MS[attempt - 1];
      const delay = retry ?? job.repeatAfterMs;
      const phase = retry === undefined ? "dead" : "retry";
      const failed = sql
        .exec(
          "UPDATE _nileo_jobs SET phase=?, wake_at=?, lease=null WHERE name=? AND lease=? RETURNING name",
          phase,
          delay === undefined ? null : now() + delay,
          name,
          lease,
        )
        .toArray();
      if (failed.length) console.error("salon job failed", { name, attempt, phase });
      return;
    }
    sql.exec(
      `UPDATE _nileo_jobs SET phase='done', wake_at=null, lease=null, last_success=?
       WHERE name=? AND lease=?`,
      now(),
      name,
      lease,
    );
  }

  async function drain() {
    await armRecovery();
    const start = now();
    const due = plan()
      .filter(({ at }) => at <= start)
      .slice(0, MAX_JOBS);
    for (const { name } of due) {
      const job = jobs[name];
      if (job) await execute(name, job);
      if (now() - start >= 20_000) break;
    }
    await rearm();
  }

  return {
    /** Pair each call with schedule() in finally, even if the request fails. */
    async beforeWrite() {
      writers++;
      try {
        await armRecovery();
      } catch (error) {
        writers--;
        throw error;
      }
    },
    schedule() {
      if (writers) writers--;
      return rearm();
    },
    alarm() {
      running ??= drain().finally(() => {
        running = undefined;
      });
      return running;
    },
  };
}
