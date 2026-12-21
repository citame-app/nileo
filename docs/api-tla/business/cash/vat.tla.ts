// 100 inclusive of 21% VAT. First correction rounds 8.5 to 9, final correction exhausts remaining tax.
let gross = 100;
let tax = 17;
export function half() {
  if (gross > 0) {
    tax -= gross === 50 ? tax : 9;
    gross -= 50;
  }
}
export const balanced = () => gross > 0 || tax === 0;
