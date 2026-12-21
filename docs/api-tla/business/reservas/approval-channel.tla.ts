// One client, onlineApprovalRequired enabled, no deposit.
let booked = false;
let pending = false;
let confirmed = false;
let accepted = false;
export function onlineBooking() {
  if (!booked) {
    booked = true;
    pending = true;
  }
}
export function acceptWaitlistOffer() {
  if (!booked) {
    booked = true;
    pending = true;
  }
}
export function salonAccepts() {
  if (pending) {
    pending = false;
    confirmed = true;
    accepted = true;
  }
}
export const confirmationRequiresApproval = () => !confirmed || accepted;
