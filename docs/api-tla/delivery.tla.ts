let attempt = 1;
let accepted = 0;
let marked = false;
let finished = false;
let submitted = false;

export function beginDispatch() {
  if (!finished && !marked) marked = true;
}
export function providerAccepts() {
  if (marked && !submitted && !finished) {
    accepted += 1;
    submitted = true;
  }
}
export function recordSent() {
  if (submitted) finished = true;
}
export function confirmedRejection() {
  if (marked && !submitted && !finished) {
    marked = false;
    if (attempt === 1) attempt = 2;
    else finished = true;
  }
}
export function reclaimAfterCrash() {
  if (!finished) {
    if (marked || attempt === 2) finished = true;
    else attempt = 2;
  }
}
export const atMostOnce = () => accepted <= 1;
