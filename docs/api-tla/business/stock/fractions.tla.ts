// One item, initially reserved. Each visit uses half. A whole unit can be
// deducted only after the reservation is released.
let reserved = true;
let stock = 1;
let carry = 0;
let doneA = false;
let doneB = false;
let reversedA = false;
let reversedB = false;
let deducted = 0;
let restored = 0;

export function releaseReservation() {
  reserved = false;
}
export function completeA() {
  if (!doneA) {
    doneA = true;
    carry = 1;
  }
}
export function completeB() {
  if (doneA && !doneB) {
    doneB = true;
    if (carry === 1) {
      carry = 0;
      if (!reserved) {
        stock -= 1;
        deducted += 1;
      }
    } else carry = 1;
  }
}
export function correct(first: boolean) {
  if ((first && doneA && !reversedA) || (!first && doneB && !reversedB)) {
    if (first) reversedA = true;
    else reversedB = true;
    if (carry === 0) {
      if (deducted > restored) {
        stock += 1;
        restored += 1;
      }
      carry = 1;
    } else carry = 0;
  }
}
export const noPhantomStock = () => stock <= 1;
export const restoredOnCorrection = () => !(reversedA || reversedB) || stock === 1;
