// One feed. The second refresh can claim a new timestamp after the manual throttle.
let oldInFlight = false;
let newInFlight = false;
let requestedNew = false;
let appliedNew = false;
let busy = false;
export function readFree() {
  if (!requestedNew) oldInFlight = true;
}
export function readBusyAfterExternalBooking() {
  if (!requestedNew) {
    requestedNew = true;
    newInFlight = true;
  }
}
export function commitBusyUnderCalendarLock() {
  if (newInFlight) {
    appliedNew = true;
    busy = true;
    newInFlight = false;
  }
}
export function commitFreeUnderCalendarLock() {
  if (oldInFlight) {
    if (!requestedNew) busy = false;
    oldInFlight = false;
  }
}
export const noStaleReopen = () => !appliedNew || busy;
