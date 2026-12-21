// Request starts before expiry. All competitors serialize on the same entry.
let expired = false;
let state = 0;
let decidedLate = false;

export function deadline() {
  expired = true;
}
export function acceptAfterLock() {
  if (state === 0 && !expired) {
    decidedLate = expired;
    state = 1;
  }
}
export function expireOffer() {
  if (expired && state === 0) state = 2;
}
export const validAtDecision = () => !decidedLate;
