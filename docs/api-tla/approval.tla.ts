let pending = true;
let overdue = false;
let lateConfirmation = false;

export function deadline() {
  overdue = true;
}
export function sweep() {
  if (pending && overdue) pending = false;
}
export function approve() {
  if (pending && !overdue) {
    lateConfirmation = overdue;
    pending = false;
  }
}
export const noLateConfirmation = () => !lateConfirmation;
