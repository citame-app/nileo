/**
 * Every page of the signed-in app, and how a page opens another. Each tab is a navigation stack
 * of these routes; a page reads `useNav()` to push, pop or replace in the stack it is in.
 */
import { context } from "nsh";
import type { BusinessRoute } from "./screens/business/routes";
import type { CatalogRoute } from "./screens/catalog/routes";
import type { MoneyRoute } from "./screens/money/routes";
import type { SalesRoute } from "./screens/sales/routes";
import type { SettingsRoute } from "./screens/settings/routes";

export type Route =
  | { kind: "agenda" }
  | { kind: "inbox" }
  | { kind: "more" }
  /** One box that finds pages, clients, services, team, products, passes and gift cards. */
  | { kind: "search" }
  | { kind: "appointment"; id: string }
  /** A new booking; `date` (the salon's `YYYY-MM-DD`), professional and client start chosen. */
  | {
      kind: "newBooking";
      date?: string;
      staffId?: string;
      clientId?: string;
      /** Services that start chosen ("book again"). */
      serviceIds?: string[];
    }
  /** Blocks a time of a day (the salon's `YYYY-MM-DD`) for a professional. */
  | { kind: "blockTime"; date?: string; staffId?: string }
  | { kind: "reschedule"; appointmentId: string }
  | { kind: "clients" }
  | { kind: "client"; id: string }
  /** Contacts from the phone (a vCard file) into the directory. */
  | { kind: "clientImport" }
  | { kind: "waitlist" }
  | { kind: "timeClock" }
  | { kind: "messages" }
  | { kind: "conversation"; clientId: string }
  | MoneyRoute
  | SalesRoute
  | CatalogRoute
  | BusinessRoute
  | SettingsRoute;

export interface Nav {
  push(route: Route): void;
  pop(): void;
  replace(route: Route): void;
  /** Goes back to the tab's first page. */
  popToRoot(): void;
}

/** Whether the section the page is in is the one on screen. */
export const SectionShown = context<() => boolean>(() => true);

const fallback: Nav = { push() {}, pop() {}, replace() {}, popToRoot() {} };

/** The stack the page is in. */
export const NavContext = context<Nav>(fallback);
export const useNav = () => NavContext();
