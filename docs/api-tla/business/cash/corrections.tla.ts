// Initial gross 110 including 10 tip. Invoice gross 100. Two independent refunds of 55.
let a = 0;
let b = 0;
let total = 0;
export function readA() {
  if (a === 0 && b <= 0) a = total === 0 ? 55 : 45;
}
export function readB() {
  if (b === 0 && a <= 0) b = total === 0 ? 55 : 45;
}
export function issueA() {
  if (a > 0) {
    total += a;
    a = -1;
  }
}
export function issueB() {
  if (b > 0) {
    total += b;
    b = -1;
  }
}
export const cap = () => total <= 100;
export const fullyCorrected = () => a !== -1 || b !== -1 || total === 100;
