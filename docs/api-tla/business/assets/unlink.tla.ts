// One successfully redeemed intercentre payment. FK ON DELETE SET NULL.
let linked = true;
let refundRecorded = false;
let reversalPending = false;
let credited = false;
export function unlink() {
  if (refundRecorded && !reversalPending) linked = false;
}
export function refund() {
  if (linked && !refundRecorded) {
    refundRecorded = true;
    reversalPending = true;
  }
}
export function reverse() {
  if (linked && reversalPending) {
    reversalPending = false;
    credited = true;
  }
}
export const canResolve = () => !reversalPending || linked;
export const creditAfterConfirmation = () => !credited || (refundRecorded && !reversalPending);
