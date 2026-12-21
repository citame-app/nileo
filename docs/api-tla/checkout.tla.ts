// One order, one capture for the full balance, one refund identifier.
let closed = false;
let captured = false;
let manual = false;
let credits = 0;
let requested = false;
let dispatched = false;
let calls = 0;

export function voidBeforeCapture() {
  if (!captured) closed = true;
}
export function successfulCallback() {
  if (!captured && !manual) {
    if (closed) manual = true;
    else {
      captured = true;
      credits += 1;
    }
  }
}
export function requestRefund() {
  if (captured || manual) requested = true;
}
export function claimDispatch() {
  if (requested && !dispatched) {
    dispatched = true;
    calls += 1;
  }
}
export const oneCredit = () => credits <= 1 && !(closed && captured);
export const oneDispatch = () => calls <= 1 && (calls === 0 || captured || manual);
