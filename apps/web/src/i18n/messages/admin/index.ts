import { agendaEn, agendaEsES } from "./agenda";
import { bookingControlsEn, bookingControlsEsES } from "./booking-controls";
import { calendarEn, calendarEsES } from "./calendar";
import { calendarUiEn, calendarUiEsES } from "./calendar-ui";
import { clientsEn, clientsEsES } from "./clients";
import { commonEn, commonEsES } from "./common";
import { deskEn, deskEsES } from "./desk";
import { drawerEn, drawerEsES } from "./drawer";
import { reportsEn, reportsEsES } from "./reports";
import { reportsFinanceEn, reportsFinanceEsES } from "./reports-finance";
import { resourcesEn, resourcesEsES } from "./resources";
import { servicesEn, servicesEsES } from "./services";
import { settingsEn, settingsEsES } from "./settings";
import { staffEn, staffEsES } from "./staff";
import { timeClockEn, timeClockEsES } from "./time-clock";
import { walkinEn, walkinEsES } from "./walkin";
// @@imports

/** Dashboard catalogs: one file per area keeps `en` and `es-ES` side by side and type-checked. */
export const adminEn = {
  ...commonEn,
  ...calendarEn,
  ...calendarUiEn,
  ...walkinEn,
  ...drawerEn,
  ...clientsEn,
  ...servicesEn,
  ...resourcesEn,
  ...staffEn,
  ...timeClockEn,
  ...deskEn,
  ...reportsEn,
  ...reportsFinanceEn,
  ...settingsEn,
  ...agendaEn,
  ...bookingControlsEn,
  // @@en
} as const;
export const adminEsES: Record<keyof typeof adminEn, string> = {
  ...commonEsES,
  ...calendarEsES,
  ...calendarUiEsES,
  ...walkinEsES,
  ...drawerEsES,
  ...clientsEsES,
  ...servicesEsES,
  ...resourcesEsES,
  ...staffEsES,
  ...timeClockEsES,
  ...deskEsES,
  ...reportsEsES,
  ...reportsFinanceEsES,
  ...settingsEsES,
  ...agendaEsES,
  ...bookingControlsEsES,
  // @@es
};
