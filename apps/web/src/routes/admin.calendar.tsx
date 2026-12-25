import { permissionsFor } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { AlertIcon } from "~/components/ui/icons";
import { CalendarView } from "~/features/admin/calendar/calendar-view";
import { rangeFor } from "~/features/admin/calendar/logic";
import { type CalendarSearch, validateCalendarSearch } from "~/features/admin/calendar/search";
import { adminHead } from "~/features/admin/route-head";
import { useI18n } from "~/i18n/react";
import {
  calendarPreferencesQuery,
  calendarQuery,
  calendarScope,
  staffQuery,
} from "~/lib/admin-queries";
import { localDateOf } from "~/lib/format";
import { calendarWaitlistQuery } from "~/lib/waitlist-queries";
import { routeEndpoints } from "~/server/request";

type RawSearch = Partial<CalendarSearch> & { panel?: "theme"; notice?: "forbidden" };

export const Route = createFileRoute("/admin/calendar")({
  // The default date is "today in the salon timezone", which is only known with the salon: the
  // page fills it in, so an absent date stays absent in the URL.
  validateSearch: (raw: Record<string, unknown>): RawSearch => {
    const parsed = validateCalendarSearch(raw, "");
    return {
      // Day is the default view: like the date, it stays out of the URL until someone picks one.
      view: parsed.view === raw.view ? parsed.view : undefined,
      // The router retains raw keys that a validator omits, including unsupported date aliases.
      date: parsed.date || undefined,
      ...(parsed.staff ? { staff: parsed.staff } : {}),
      ...(parsed.working ? { working: true } : {}),
      ...(parsed.appointment ? { appointment: parsed.appointment } : {}),
      ...(parsed.rebook ? { rebook: parsed.rebook } : {}),
      ...(parsed.client ? { client: parsed.client } : {}),
      ...(raw.panel === "theme" ? { panel: "theme" } : {}),
      ...(raw.notice === "forbidden" ? { notice: "forbidden" } : {}),
    };
  },
  loaderDeps: ({ search }) => ({ date: search.date, view: search.view, staff: search.staff }),
  loader: async ({ context, deps, cause }) => {
    // The initial response and route preloads have real content before React paints. Changing
    // calendar filters in place still commits immediately and fetches the exact new range.
    if (cause === "stay" || !context.session) return;
    const { timezone } = context.salon;
    const date = deps.date ?? localDateOf(new Date().toISOString(), timezone);
    const { user, accessPreset } = context.session;
    const permissions = permissionsFor(user.role, accessPreset);
    const resources = deps.view === "resources" && permissions.allCalendars;
    const view = deps.view === "resources" && !resources ? "day" : (deps.view ?? "day");
    const { from, to, dates } = rangeFor(view, date, timezone);
    const staffIds = permissions.allCalendars && !resources ? deps.staff?.split(",") : undefined;
    const accessScope = calendarScope(context.session);
    await Promise.allSettled([
      context.queryClient.ensureQueryData(
        calendarQuery(
          { from, to, staffIds, accessScope, resourceOccupancy: resources ? "1" : undefined },
          routeEndpoints,
        ),
      ),
      context.queryClient.ensureQueryData(staffQuery(routeEndpoints)),
      ...(permissions.clients && permissions.editCalendar
        ? [
            context.queryClient.prefetchQuery(
              calendarWaitlistQuery(
                { userId: user.id, accessScope },
                { fromDate: dates[0] ?? date, toDate: dates.at(-1) ?? date },
                routeEndpoints,
              ),
            ),
          ]
        : []),
    ]);
  },
  head: adminHead("calendar.title"),
  component: CalendarPage,
});

function CalendarPage() {
  const { t, timeZone } = useI18n();
  const { session } = Route.useRouteContext();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  // Without a view in the URL the calendar opens on the person's saved default.
  const preferences = useQuery({
    ...calendarPreferencesQuery(session?.user.id ?? ""),
    enabled: Boolean(session),
  });
  if (!session) return null;
  const permissions = permissionsFor(session.user.role, session.accessPreset);
  const accessScope = calendarScope(session);
  const date = search.date ?? localDateOf(new Date().toISOString(), timeZone);
  return (
    <>
      {search.notice === "forbidden" && (
        <p
          role="alert"
          className="mb-4 flex items-start gap-3 rounded-lg border border-warning-fg/40 bg-warning-soft p-4 text-warning-fg"
        >
          <AlertIcon className="mt-0.5 shrink-0" />
          {t("admin.notice.forbidden")}
        </p>
      )}
      <CalendarView
        key={accessScope}
        accessScope={accessScope}
        userId={session.user.id}
        search={{
          view: ((view) => (view === "resources" && !permissions.allCalendars ? "day" : view))(
            search.view ?? preferences.data?.defaultView ?? "day",
          ),
          date,
          ...(search.staff ? { staff: search.staff } : {}),
          ...(search.working ? { working: true } : {}),
          ...(search.appointment ? { appointment: search.appointment } : {}),
          ...(search.rebook ? { rebook: search.rebook } : {}),
          ...(search.client ? { client: search.client } : {}),
        }}
        onSearchChange={(next) => void navigate({ search: next, replace: true })}
        role={permissions.allCalendars ? "owner" : session.user.role}
        bookingRole={session.user.role}
        readOnly={!permissions.editCalendar}
        ownStaffId={session.staffId}
        accessPreset={session.accessPreset}
      />
    </>
  );
}
