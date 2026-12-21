// The final recipient check is the dispatch decision. The subsequent network call is outside the model.
let allowed = true;
let prepared = false;
let sent = false;
let withdrawnBeforeSend = false;
export function prepare() {
  if (allowed && !sent) prepared = true;
}
export function optOut() {
  allowed = false;
}
export function dispatch() {
  if (prepared && !sent && allowed) {
    withdrawnBeforeSend = !allowed;
    sent = true;
  }
}
export const consentAtDispatch = () => !withdrawnBeforeSend;
