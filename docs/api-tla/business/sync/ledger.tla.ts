// One principal and mutation ID. Two distinct payloads with distinct fingerprints.
let stored = false;
let applied = 0;
let fingerprint = 0;
let acknowledgedOther = false;
export function submit(intent: 1 | 2) {
  if (stored) {
    if (fingerprint === intent) acknowledgedOther = intent !== applied;
  } else {
    applied = intent;
    fingerprint = intent;
    stored = true;
  }
}
export const sameIntentOnApplied = () => !acknowledgedOther;
