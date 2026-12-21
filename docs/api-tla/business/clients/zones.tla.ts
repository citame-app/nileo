let count = 49;
let a = 0;
let b = 0;
export function checkA() {
  if (a === 0 && b !== 1 && count < 50) a = 1;
}
export function checkB() {
  if (b === 0 && a !== 1 && count < 50) b = 1;
}
export function insertA() {
  if (a === 1) {
    count += 1;
    a = 2;
  }
}
export function insertB() {
  if (b === 1) {
    count += 1;
    b = 2;
  }
}
export const zoneLimit = () => count <= 50;
