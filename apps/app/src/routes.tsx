/** The page each route shows. */
import type { Route } from "./nav";
import { Agenda } from "./screens/Agenda";
import { AppointmentDetail } from "./screens/AppointmentDetail";
import { BlockTime } from "./screens/BlockTime";
import { NewBooking } from "./screens/booking/NewBooking";
import { Reschedule } from "./screens/booking/Reschedule";
import { renderBusiness } from "./screens/business/routes";
import { renderCatalog } from "./screens/catalog/routes";
import { ClientDetail } from "./screens/clients/ClientDetail";
import { Clients } from "./screens/clients/Clients";
import { ContactsImport } from "./screens/clients/ContactsImport";
import { Inbox } from "./screens/Inbox";
import { More } from "./screens/More";
import { Conversation } from "./screens/messages/Conversation";
import { Messages } from "./screens/messages/Messages";
import { renderMoney } from "./screens/money/routes";
import { Search } from "./screens/Search";
import { renderSales } from "./screens/sales/routes";
import { renderSettings } from "./screens/settings/routes";
import { TimeClock } from "./screens/timeclock/TimeClock";
import { Waitlist } from "./screens/waitlist/Waitlist";

export function renderRoute(route: Route) {
  const area =
    renderMoney(route) ??
    renderSales(route) ??
    renderCatalog(route) ??
    renderBusiness(route) ??
    renderSettings(route);
  if (area) return area;
  switch (route.kind) {
    case "agenda":
      return <Agenda />;
    case "inbox":
      return <Inbox />;
    case "more":
      return <More />;
    case "search":
      return <Search />;
    case "appointment":
      return <AppointmentDetail appointmentId={route.id} />;
    case "newBooking":
      return (
        <NewBooking
          date={route.date}
          staffId={route.staffId}
          clientId={route.clientId}
          serviceIds={route.serviceIds}
        />
      );
    case "blockTime":
      return <BlockTime date={route.date} staffId={route.staffId} />;
    case "reschedule":
      return <Reschedule appointmentId={route.appointmentId} />;
    case "clients":
      return <Clients />;
    case "client":
      return <ClientDetail id={route.id} />;
    case "clientImport":
      return <ContactsImport />;
    case "waitlist":
      return <Waitlist />;
    case "timeClock":
      return <TimeClock />;
    case "messages":
      return <Messages />;
    case "conversation":
      return <Conversation clientId={route.clientId} />;
  }
}
