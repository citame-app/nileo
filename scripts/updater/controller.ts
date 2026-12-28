export type Channel = "stable" | "main" | "manual";
export function revision(value: unknown): value is string {
  return typeof value === "string" && /^sha-[a-f0-9]{40}$/.test(value);
}
export function stable(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value)
  );
}
export function newer(candidate: string, current: string) {
  if (!stable(candidate) || !stable(current)) return false;
  const a = candidate.split(".").map(Number),
    b = current.split(".").map(Number);
  return (a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!) > 0;
}
export function releaseVersion(input: unknown) {
  const r = input as Record<string, unknown>;
  const tag = r?.tag_name;
  if (
    r?.draft !== false ||
    r?.prerelease !== false ||
    typeof tag !== "string" ||
    !tag.startsWith("v") ||
    !stable(tag.slice(1)) ||
    r.html_url !== "https://github.com/citame-app/nileo/releases/tag/" + tag
  )
    throw Error("Invalid release");
  return tag.slice(1);
}
export class PreflightError extends Error {}

type Phase =
  "idle" | "available" | "backup" | "deploying" | "verifying" | "rollback" | "failed" | "complete";
export type State = {
  channel?: Channel;
  phase: Phase;
  current: string;
  latest: string | null;
  automatic: boolean;
  hour: number;
  lastDay: string;
  error: string | null;
};
export type Operations = {
  provider: string;
  main?: () => Promise<string | null>;
  current(main?: boolean): Promise<string>;
  latest(): Promise<string | null>;
  backup?: () => Promise<void>;
  deploy(version: string): Promise<void>;
  verify(version: string): Promise<boolean>;
  save(state: State): void;
};
export class Controller {
  private state: State;
  private busy = false;
  constructor(
    private ops: Operations,
    initial?: State,
  ) {
    this.state = initial ?? {
      phase: "idle",
      current: "",
      latest: null,
      automatic: false,
      hour: 3,
      lastDay: "",
      error: null,
    };
    if (["backup", "deploying", "verifying", "rollback"].includes(this.state.phase)) {
      this.change({ phase: "failed", automatic: false, error: "interrupted" });
    }
  }
  private change(patch: Partial<State>) {
    const next = { ...this.state, ...patch };
    if (patch.automatic === false) next.channel = "manual";
    this.ops.save(next);
    this.state = next;
  }
  get channel(): Channel {
    return this.state.channel ?? (this.state.automatic ? "stable" : "manual");
  }
  private candidate() {
    return this.channel === "main" ? this.ops.main!() : this.ops.latest();
  }
  private eligible(v: string, current: string) {
    return this.channel === "main" ? revision(v) && v !== current : newer(v, current);
  }
  status() {
    const { lastDay, ...visible } = this.state;
    return {
      ...visible,
      channel: this.channel,
      mainSupported: !!this.ops.main,
      enabled: true,
      provider: this.ops.provider,
      backup: !!this.ops.backup,
    };
  }
  schedule(automatic: boolean, hour: number, channel: Channel = automatic ? "stable" : "manual") {
    if (
      this.busy ||
      automatic !== (channel !== "manual") ||
      (channel === "main" && !this.ops.main) ||
      !Number.isInteger(hour) ||
      hour < 0 ||
      hour > 23 ||
      (automatic && !this.ops.backup)
    )
      throw Error("Invalid schedule");
    this.change({
      automatic,
      hour,
      channel,
      ...(channel !== this.channel
        ? { latest: null, ...(this.state.phase === "available" ? { phase: "idle" as const } : {}) }
        : {}),
    });
  }
  async check(manual = false) {
    if (this.busy) return;
    this.busy = true;
    try {
      const current = await this.ops.current(this.channel === "main");
      if (!stable(current) && !(this.channel === "main" && revision(current)))
        throw Error("Unknown installation");
      if (this.state.current !== current) this.change({ current, latest: null });
      const candidate = await this.candidate();
      const latest = candidate && this.eligible(candidate, current) ? candidate : null;
      const retain = !manual && this.state.phase === "failed" && this.state.error !== "check";
      this.change({
        current,
        latest,
        phase: retain ? "failed" : latest ? "available" : "idle",
        error: retain ? this.state.error : null,
      });
    } catch {
      this.change({ phase: "failed", latest: null, error: "check" });
    } finally {
      this.busy = false;
    }
  }
  async tick(now: Date) {
    if (this.busy) return;
    await this.check();
    const day = now.toISOString().slice(0, 10);
    const s = this.state;
    if (
      !this.busy &&
      s.automatic &&
      s.phase === "available" &&
      s.latest &&
      (this.channel === "main" || (s.hour === now.getUTCHours() && s.lastDay !== day))
    ) {
      this.change({ lastDay: day });
      await this.install(s.latest, true);
    }
  }
  install(version: string, backup: boolean) {
    if (
      this.busy ||
      version !== this.state.latest ||
      !this.eligible(version, this.state.current) ||
      (this.channel === "main" && !backup) ||
      (backup && !this.ops.backup) ||
      ["interrupted", "unconfirmed", "rollback_failed"].includes(this.state.error ?? "")
    )
      throw Error("Unavailable");
    this.busy = true;
    return this.run(version, backup).finally(() => {
      this.busy = false;
    });
  }
  private async run(version: string, backup: boolean) {
    const previous = this.state.current;
    this.change({ phase: backup ? "backup" : "deploying", error: null });
    try {
      if (
        (await this.candidate()) !== version ||
        (await this.ops.current(this.channel === "main")) !== previous
      )
        throw Error("Stale");
    } catch {
      this.change({ phase: "failed", error: "check", latest: null });
      return;
    }
    try {
      if (backup) await this.ops.backup!();
    } catch {
      this.change({ phase: "failed", error: "backup", automatic: false });
      return;
    }
    this.change({ phase: "deploying" });
    try {
      await this.ops.deploy(version);
      this.change({ phase: "verifying" });
      if (!(await this.ops.verify(version))) throw Error("Not ready");
      this.change({ phase: "complete", current: version, latest: null });
    } catch (error) {
      if (error instanceof PreflightError) {
        this.change({ phase: "failed", error: "preflight", automatic: false });
        return;
      }
      // Queued deployments can start after our deadline. Never call the old instance a rollback.
      if (
        this.ops.provider !== "docker" &&
        (await this.ops.current(this.channel === "main").catch(() => null)) !== version
      ) {
        this.change({ phase: "failed", error: "unconfirmed", automatic: false, latest: null });
        return;
      }
      this.change({ phase: "rollback" });
      try {
        await this.ops.deploy(previous);
        if (!(await this.ops.verify(previous))) throw Error("Rollback failed", { cause: error });
        this.change({ phase: "failed", error: "rolled_back", automatic: false });
      } catch {
        this.change({ phase: "failed", error: "rollback_failed", automatic: false, latest: null });
      }
    }
  }
}
