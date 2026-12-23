import { NileoBooking } from "./elements.js";
import { NileoChoices } from "./choices.js";
export { NileoBooking, NileoChoices };
export type { NileoChoice } from "./choices.js";
export * from "./client.js";

declare global {
  interface HTMLElementTagNameMap {
    "nileo-booking": NileoBooking;
    "nileo-choices": NileoChoices;
  }
}

if (typeof customElements !== "undefined") {
  if (!customElements.get("nileo-choices")) customElements.define("nileo-choices", NileoChoices);
  if (!customElements.get("nileo-booking")) customElements.define("nileo-booking", NileoBooking);
}
