// Two mergeable profiles, one with 20 active members, the other with one.
let count = 20;
let linked = false;
export function merge() {
  if (!linked && count + 1 <= 20) {
    linked = true;
    count += 1;
  }
}
export function archive() {
  if (count === 20) count -= 1;
}
export function add() {
  if (count < 20) count += 1;
}
export const householdLimit = () => count <= 20;
