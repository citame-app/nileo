let closed = false;
let generation = 0;
let stale = false;
export function closeSameBalance(reviewed: 0 | 1) {
  if (!closed && reviewed === generation) {
    closed = true;
    stale = reviewed !== generation;
  }
}
export function reopen() {
  if (closed && generation === 0) {
    generation = 1;
    closed = false;
  }
}
export const staleCloseCannotWin = () => !stale;
