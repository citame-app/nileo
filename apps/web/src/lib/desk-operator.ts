import { DESK_OPERATOR_HEADER, type DeskUnlocked } from "@sob/contracts";

/**
 * Front-desk mode in the browser: who unlocked this tab with their PIN and when the page was
 * last used. Requests then act as them. Kept per tab, so a reload does not unlock another one.
 */
type State = { operator: DeskUnlocked | null; activeAt: number };

const KEY = "sob.desk";
const listeners = new Set<() => void>();
let state: State = { operator: null, activeAt: Date.now() };

function load() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as State | null;
    if (saved && typeof saved.activeAt === "number") state = saved;
  } catch {
    // Storage may be unavailable; the page then simply asks for the PIN.
  }
}
if (typeof window !== "undefined") load();

function save() {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    // Not fatal: the operator is still kept in memory.
  }
  for (const listener of listeners) listener();
}

export const deskOperator = {
  get: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  unlock(operator: DeskUnlocked, now = Date.now()) {
    state = { operator, activeAt: now };
    save();
  },
  lock() {
    if (!state.operator) return;
    state = { operator: null, activeAt: state.activeAt };
    save();
  },
  /** Called on use; stored at most every few seconds. */
  touch(now = Date.now()) {
    if (now - state.activeAt < 5000) {
      state.activeAt = now;
      return;
    }
    state = { ...state, activeAt: now };
    save();
  },
  idleFor: (minutes: number, now = Date.now()) => now - state.activeAt >= minutes * 60_000,
};

/** The header that makes a request act as whoever unlocked the page. */
export function deskHeaders(): Record<string, string> {
  return state.operator ? { [DESK_OPERATOR_HEADER]: state.operator.staffId } : {};
}
