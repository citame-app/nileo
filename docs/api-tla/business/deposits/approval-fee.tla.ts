// Confirmed 25 EUR deposit, 100 EUR receipt, approval still pending, late rate 50%.
// Only the salon rejects this booking, either manually or on expiry.
let cutoff = false;
let approvalExpired = false;
let pending = true;
let rejected = false;
let retained = 0;
let receivable = 0;
let finalized = false;
export function deadline() {
  cutoff = true;
}
export function expireApproval() {
  approvalExpired = true;
}
export function sweepApproval() {
  if (pending && approvalExpired) {
    pending = false;
    rejected = true;
  }
}
export function rejectManually() {
  if (pending) {
    pending = false;
    rejected = true;
  }
}
export function finalizeCancellation() {
  if (!pending && !finalized) {
    const rate = rejected ? 0 : cutoff ? 50 : 0;
    retained = rate === 50 ? 25 : 0;
    receivable = rate - retained;
    finalized = true;
  }
}
export const noPenaltyForApprovalExpiry = () => retained + receivable === 0;
