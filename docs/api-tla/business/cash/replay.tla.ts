let drawer = 1;
let first = false;
let second = false;
export function adjustmentWithoutSession() {
  if (drawer === 1) first = true;
  if (drawer === 2 && !first) second = true;
}
export function closeAndOpen() {
  drawer = 2;
}
export const once = () => !(first && second);
