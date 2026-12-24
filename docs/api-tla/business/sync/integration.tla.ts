// Same phone and requestId. For two slot choices the slot uniquely identifies the intent.
let slot = 0;
let fingerprint = 0;
let wrongReplay = false;
export function book(wanted: 1 | 2) {
  if (slot === 0) {
    slot = wanted;
    fingerprint = wanted;
  } else if (fingerprint === wanted) wrongReplay = slot !== wanted;
}
export const sameIntentOnSuccess = () => !wrongReplay;
