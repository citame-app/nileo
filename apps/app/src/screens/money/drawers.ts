/**
 * The salon's cash drawers as the register screens keep them: the open ones, the recently closed
 * ones that can be reopened, and the rules for opening another (a maximum, one per professional).
 */
import type { CashDrawers, CashSession } from "@sob/contracts";

/** The drawers after the API answered with one of them (opened, moved, closed or reopened). */
export function withSession(drawers: CashDrawers, session: CashSession): CashDrawers {
  const sessions = drawers.sessions.filter((s) => s.id !== session.id);
  const closed = drawers.closed.filter((s) => s.id !== session.id);
  if (session.closedAt) return { ...drawers, sessions, closed: [session, ...closed] };
  const index = drawers.sessions.findIndex((s) => s.id === session.id);
  const next = [...sessions];
  next.splice(index < 0 ? next.length : index, 0, session);
  return { ...drawers, sessions: next, closed };
}

/** Whether the salon's maximum allows opening one more drawer. */
export const canOpenAnother = (drawers: CashDrawers) =>
  drawers.sessions.length < Math.max(1, drawers.maxOpen);

/** One register as before: a single drawer, shown in place instead of as a list. */
export const singleRegister = (drawers: CashDrawers) => drawers.maxOpen <= 1;

/** Professionals who can still get a drawer of their own: the ones without an open one. */
export function freeStaff<T extends { id: string }>(
  staff: readonly T[],
  drawers: CashDrawers,
): T[] {
  const taken = new Set(drawers.sessions.flatMap((s) => (s.staffId ? [s.staffId] : [])));
  return staff.filter((member) => !taken.has(member.id));
}

/** The name a drawer shows: its own, its professional's, or the register's. */
export function drawerTitle(session: CashSession, fallback: string): string {
  return session.name ?? session.staffName ?? fallback;
}

/** A reopening reason the API accepts (3 to 300 characters). */
export const validReopenReason = (reason: string) => {
  const length = reason.trim().length;
  return length >= 3 && length <= 300;
};
