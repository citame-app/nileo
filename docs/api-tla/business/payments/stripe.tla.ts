// Initial state: valid pending Stripe checkout, manual reconciliation window open.
let paid = false;
let reference = false;
let callbackSeen = false;
let refundRequested = false;
let dispatched = false;
let providerCalled = false;

export function manuallySettle() {
  if (!paid) paid = true;
}
export function receivePaidWithIntent() {
  callbackSeen = true;
  if (!paid) paid = true;
  if (!reference) reference = true;
}
export function reserveRefund() {
  if (paid) refundRequested = true;
}
export function executeRefund() {
  if (refundRequested && !dispatched && reference) {
    dispatched = true;
    providerCalled = reference;
  }
}
export const canReachProviderAfterValidCallback = () => !dispatched || providerCalled;
export const recoveredReference = () => !callbackSeen || reference;
