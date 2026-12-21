// One immutable checkout, funded by a remote gift card or a conventional tender.
let selected = false;
let gift = false;
let debit = false;
let paid = false;
let active = false;
export function openCheckout(hasGift: boolean) {
  if (!selected) {
    selected = true;
    gift = hasGift;
  }
}
export function debitRemoteGift() {
  if (selected && !paid && !gift) debit = true;
}
export function recordChainTender() {
  if (debit) {
    paid = true;
    active = gift;
  }
}
export function payByCard() {
  if (selected && !paid && !debit) {
    paid = true;
    active = gift;
  }
}
export const noGiftForGift = () => !(debit && paid && active);
export const noGiftDebit = () => !(gift && debit);
