// An unpaid hold after the free cancellation cutoff. The sweep and cancellation serialize.
let overdue = false;
let booked = true;
let expired = false;
let fee = 0;
let overdueFee = 0;
export function holdDeadline() {
  overdue = true;
}
export function sweep() {
  if (booked && overdue) {
    booked = false;
    expired = true;
  }
}
export function cancel() {
  if (booked) {
    booked = false;
    expired = overdue;
    fee = overdue ? 0 : 25;
    if (overdue) overdueFee = fee;
  }
}
export const expiredIsFree = () => overdueFee === 0;
export const noDebtOnExpiry = () => !expired || fee === 0;
