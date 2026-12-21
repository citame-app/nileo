// Two identical attempts without guest ids, overbooking allowed or two available seats per staff.
let a = 0;
let b = 0;
let guests = 0;
export function firstLookup() {
  if (a === 0 && b !== 1 && guests === 0) a = 1;
}
export function secondLookup() {
  if (b === 0 && a !== 1 && guests === 0) b = 1;
}
export function firstBooking() {
  if (a === 1) {
    guests += 2;
    a = 2;
  }
}
export function secondBooking() {
  if (b === 1) {
    guests += 2;
    b = 2;
  }
}
export const oneGroup = () => guests <= 2;
