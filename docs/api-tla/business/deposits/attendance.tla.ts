// Confirmed deposit, pending approval with no expiry.
let started = false;
let approved = false;
let booked = true;
let penalized = false;
export function beginVisit() {
  started = true;
}
export function approve() {
  if (booked) approved = true;
}
export function noShow() {
  if (started && booked && approved) {
    booked = false;
    penalized = true;
  }
}
export const noPenaltyBeforeApproval = () => !penalized || approved;
