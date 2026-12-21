let stock = 2;
let held = 0;
let sold = 0;

export function reserve(quantity: 1 | 2) {
  if (stock - held >= quantity) held += quantity;
}
export function consumeOne() {
  if (held > 0) {
    stock -= 1;
    held -= 1;
    sold += 1;
  }
}
export function releaseOne() {
  if (held > 0) held -= 1;
}
export const conserved = () => stock + sold === 2 && held >= 0 && stock >= held;
