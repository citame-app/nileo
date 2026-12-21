// Fixed service, constant duration and available slot. Only the zone fee changes.
let fee = 500;
let quote = 0;
let booked = 0;
export function review() {
  if (booked === 0) quote = fee;
}
export function editZone() {
  fee = 1500;
}
export function book() {
  if (quote === fee && booked === 0) booked = fee;
}
export const reviewedFee = () => booked === 0 || booked === quote;
