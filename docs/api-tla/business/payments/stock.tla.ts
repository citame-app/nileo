// One product held for 2 money units, external card, no points or membership.
let paid = 0;
let returned = 0;
let held = true;
let open = true;
let fulfilled = false;
export function payOne() {
  if (open && paid < 2) {
    paid += 1;
    if (paid === 2) {
      open = false;
      held = false;
      fulfilled = true;
    }
  }
}
export function refundAll() {
  if (paid > 0) {
    returned = paid;
    if (!fulfilled) held = false;
    open = false;
  }
}
export function voidOrExpire() {
  if (open && paid === 0) {
    open = false;
    held = false;
  }
}
export const noStrandedHold = () => !(paid > 0 && returned === paid && !fulfilled && held);
