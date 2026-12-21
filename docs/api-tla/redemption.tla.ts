let balance = 3;
let spent = 0;
let available = true;
let visits = 0;

export function redeemGift(amount: 1 | 2 | 3) {
  // One unit of the balance is reserved.
  if (balance - 1 >= amount) {
    balance -= amount;
    spent += amount;
  }
}
export function redeemPass() {
  if (available) {
    available = false;
    visits += 1;
  }
}
export const respectsReservation = () => balance >= 1 && balance + spent === 3;
export const singleVisit = () => visits <= 1;
