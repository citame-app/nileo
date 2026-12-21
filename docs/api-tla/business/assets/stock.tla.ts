// One unit in flight. POST times out locally while receiving transaction is still running.
let timedOut = false;
let remoteUnits = 0;
let localUnits = 0;
let cancellationRecorded = false;
export function timeout() {
  timedOut = true;
}
export function recordRemoteCancellation() {
  if (timedOut && remoteUnits === 0) cancellationRecorded = true;
}
export function remoteCommit() {
  if (!cancellationRecorded) remoteUnits = 1;
}
export function cancelShipment() {
  if (cancellationRecorded) localUnits = 1;
}
export const conservation = () => localUnits + remoteUnits <= 1;
