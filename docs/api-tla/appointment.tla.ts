let version = 1;
let cancelled = false;
let moved = false;
let writes = 0;

export function cancelOriginal() {
  if (version === 1) {
    version += 1;
    cancelled = true;
    writes += 1;
  }
}
export function moveOriginal() {
  if (version === 1) {
    version += 1;
    moved = true;
    writes += 1;
  }
}
export const oneWinner = () => writes <= 1 && !(cancelled && moved);
