// Source already debited. A successful response is waiting to be recorded locally.
let pending = true;
let reversing = false;
let restored = false;
let credited = false;
export function overdueSweep() {
  if (pending) {
    pending = false;
    reversing = true;
  }
}
export function reverseRemote() {
  if (reversing) {
    restored = true;
    reversing = false;
  }
}
export function resumeReceipt() {
  if (pending) {
    credited = true;
    pending = false;
    reversing = false;
  }
}
export const backedReceipt = () => !(credited && restored);
