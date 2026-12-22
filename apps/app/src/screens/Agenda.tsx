/**
 * The agenda: a day's appointments, or a week's (Monday first) day by day, the user's own or
 * every professional's for those who see all calendars. Days are the salon's, in its time zone.
 */
import type { CalendarAppointment, TimeOff } from "@sob/contracts";
import { computed, List, PanResponder, resource, signal, Text, View } from "nsh";
import { Button, type CalendarEntry, DatePicker, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../data/api";
import { onAppointmentsChanged } from "../data/changes";
import { displayLocale } from "../data/preferences";
import { me, permissions, timeZone } from "../data/workspace";
import {
  addDays,
  dateIn,
  dayRange,
  formatDay,
  formatTime,
  formatWeek,
  formatWeekdayInitial,
  minutesBetween,
  sentenceCase,
  startOfWeek,
  weekDays,
  weekRange,
} from "../format";
import { formatDuration } from "../ui/duration";
import { useNav } from "../nav";
import {
  EmptyState,
  ErrorState,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Pill,
  Screen,
  Segmented,
  HeaderActions,
} from "../ui/kit";
import { statusLabel, statusTone } from "./status";

type Scope = "mine" | "all";
type Mode = "day" | "week";

/** A row of the week's list: a day's header (sticky), one of its appointments, or its "no appointments". */
type WeekRow =
  | { kind: "day"; date: string; count: number }
  | { kind: "appointment"; appointment: CalendarAppointment }
  | { kind: "free"; date: string };

/** A row of the day's list: an appointment, or a time blocked for a professional. */
type DayRow =
  { kind: "appointment"; appointment: CalendarAppointment } | { kind: "blocked"; entry: TimeOff };

/** How far a sideways swipe must go, in points, to change the day. */
const SWIPE_DISTANCE = 60;

export function Agenda() {
  const nav = useNav();
  const open = (id: string) => nav.push({ kind: "appointment", id });
  const today = () => dateIn(new Date(), timeZone());
  const day = signal(today());
  const mode = signal<Mode>("day");
  const canSeeAll = () => permissions()?.allCalendars === true;
  const scope = signal<Scope>("mine");
  // Someone without a staff profile (an owner who does not take bookings) sees everyone.
  const effectiveScope = (): Scope =>
    canSeeAll() && (scope() === "all" || !me()?.staffId) ? "all" : "mine";

  /** Back or forward by a day, or by a week in the week view. */
  const step = (direction: 1 | -1) =>
    day.set(addDays(day(), direction * (mode() === "week" ? 7 : 1)));
  const showDay = (date: string) => {
    day.set(date);
    mode.set("day");
  };

  const query = computed(() => {
    const profile = me();
    if (!profile) return null;
    const staffIds = effectiveScope() === "mine" && profile.staffId ? [profile.staffId] : undefined;
    // One request for the whole week (Monday to the next Monday) in the week view.
    const range = mode() === "week" ? weekRange(day(), timeZone()) : dayRange(day(), timeZone());
    return { ...range, staffIds };
  });
  const calendar = resource(query, async (range, { signal: abort }) => ({
    range,
    data: await requireApi().admin.calendar(range, abort),
  }));
  onAppointmentsChanged(() => calendar.refetch());
  // Only the answer for what shows now: a day's appointments never stand in for a week's.
  const current = computed(() => {
    const loaded = calendar();
    return loaded && loaded.range === query() ? loaded.data : undefined;
  });

  const appointments = computed(() => {
    const data = current();
    if (!data) return [];
    return [...data.appointments].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  });
  /** The day's appointments and blocked times (time off), in order of start. */
  const dayRows = computed((): DayRow[] => {
    const rows: DayRow[] = [
      ...appointments().map((appointment) => ({ kind: "appointment" as const, appointment })),
      ...(current()?.timeOff ?? []).map((entry) => ({ kind: "blocked" as const, entry })),
    ];
    const start = (row: DayRow) =>
      row.kind === "appointment" ? row.appointment.startsAt : row.entry.startsAt;
    return rows.sort((a, b) => start(a).localeCompare(start(b)));
  });
  const staffNames = computed(() => {
    const names = new Map<string, string>();
    for (const member of current()?.staff ?? []) names.set(member.id, member.displayName);
    return names;
  });
  const summary = computed(() => {
    const active = appointments().filter((a) => a.status !== "cancelled");
    if (active.length === 0) return t("agenda.summaryNone");
    return active.length === 1
      ? t("agenda.summaryOne")
      : t("agenda.summaryOther", { count: active.length });
  });

  const weekRows = computed(() => {
    const byDay = new Map<string, CalendarAppointment[]>();
    for (const appointment of appointments()) {
      const date = dateIn(new Date(appointment.startsAt), timeZone());
      byDay.set(date, [...(byDay.get(date) ?? []), appointment]);
    }
    const rows: WeekRow[] = [];
    const headers: number[] = [];
    for (const date of weekDays(day())) {
      const list = byDay.get(date) ?? [];
      headers.push(rows.length);
      rows.push({
        kind: "day",
        date,
        count: list.filter((a) => a.status !== "cancelled").length,
      });
      if (list.length === 0) rows.push({ kind: "free", date });
      for (const appointment of list) rows.push({ kind: "appointment", appointment });
    }
    return { rows, headers };
  });

  const showsToday = () =>
    mode() === "week" ? startOfWeek(day()) === startOfWeek(today()) : day() === today();

  // A sideways swipe on the list moves a day (a week in the week view). It only takes horizontal
  // moves, so the list keeps its vertical scrolling and pull to refresh.
  const swipe = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) =>
      Math.abs(g.dx) > 16 && Math.abs(g.dx) > Math.abs(g.dy) * 2,
    onPanResponderRelease: (_, g) => {
      if (Math.abs(g.dx) < SWIPE_DISTANCE) return;
      step(g.dx < 0 ? 1 : -1);
      Haptics.selection();
    },
  });

  const card = (appointment: () => CalendarAppointment) => (
    <AppointmentCard
      appointment={appointment()}
      staffName={effectiveScope() === "all" ? staffNames().get(appointment().staffId) : undefined}
      onPress={() => open(appointment().id)}
    />
  );

  const title = (
    <DatePicker
      value={day()}
      onChange={(e) => {
        if (typeof e.value === "string") day.set(e.value.slice(0, 10));
      }}
      firstDayOfWeek={1}
      accessibilityLabel={t("agenda.pickDate")}
      previousAccessibilityLabel={t("agenda.previousMonth")}
      nextAccessibilityLabel={t("agenda.nextMonth")}
      popupClass="gap-2 rounded-t-(--radius-xl) bg-card p-4"
      backdropClass="bg-foreground/30"
      calendarClass="gap-2"
      headerClass="flex-row items-center justify-between gap-2 pb-2"
      bodyClass="gap-1"
      monthClass="gap-1"
      rowClass="flex-row justify-between"
      renderItem={(item) => <CalendarItem item={item} />}
      itemClass="h-11 w-11 items-center justify-center rounded-full text-base text-foreground active:bg-muted selected:bg-primary selected:text-primary-foreground data-today:font-semibold data-today:text-accent-text data-outside:text-muted-foreground disabled:opacity-40"
      trigger={
        <View
          testID="agenda-title"
          class="min-h-12 items-center justify-center rounded-(--radius-lg) px-2"
        >
          <View class="flex-row items-center gap-1">
            <Text class="text-base font-semibold text-foreground">
              {mode() === "week"
                ? formatWeek(day(), displayLocale())
                : sentenceCase(formatDay(day(), displayLocale()))}
            </Text>
            <Text class="text-lg text-muted-foreground">▾</Text>
          </View>
          <Text class="text-xs text-muted-foreground">{summary()}</Text>
        </View>
      }
    />
  );

  const strip = (
    <View class="flex-row gap-1" role="radiogroup" accessibilityLabel={t("agenda.weekDays")}>
      <Each of={weekDays(day())}>
        {(date) => {
          const selected = () => date() === day();
          return (
            <Button
              testID={`strip-${date()}`}
              role="radio"
              selected={selected()}
              accessibilityLabel={sentenceCase(formatDay(date(), displayLocale()))}
              onPress={() => day.set(date())}
              class="min-h-12 flex-1 items-center justify-center gap-0.5 rounded-(--radius-lg) py-1.5 active:bg-muted selected:bg-primary"
            >
              <Text
                class={`text-xs ${selected() ? "text-primary-foreground" : date() === today() ? "font-semibold text-accent-text" : "text-muted-foreground"}`}
              >
                {formatWeekdayInitial(date(), displayLocale())}
              </Text>
              <Text
                class={`text-base font-semibold ${selected() ? "text-primary-foreground" : date() === today() ? "text-accent-text" : "text-foreground"}`}
              >
                {String(Number(date().slice(8)))}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );

  const header = (
    <View class="gap-3 border-b border-border bg-background px-4 pb-3 pt-2">
      <View class="flex-row items-center gap-2">
        <Button
          testID="agenda-previous"
          accessibilityLabel={
            mode() === "week" ? t("agenda.previousWeek") : t("agenda.previousDay")
          }
          onPress={() => step(-1)}
          hitSlop={8}
          class="h-10 w-10 items-center justify-center rounded-full active:bg-muted"
        >
          <Text class="text-2xl text-foreground">‹</Text>
        </Button>
        <View class="flex-1 items-center">{title}</View>
        <Button
          testID="agenda-next"
          accessibilityLabel={mode() === "week" ? t("agenda.nextWeek") : t("agenda.nextDay")}
          onPress={() => step(1)}
          hitSlop={8}
          class="h-10 w-10 items-center justify-center rounded-full active:bg-muted"
        >
          <Text class="text-2xl text-foreground">›</Text>
        </Button>
      </View>
      <If when={mode() === "day"}>{strip}</If>
      <View class="flex-row items-center gap-2">
        <View class="flex-1">
          <Segmented
            options={[
              { value: "day", label: t("agenda.day") },
              { value: "week", label: t("agenda.week") },
            ]}
            value={mode()}
            onChange={(value) => mode.set(value)}
          />
        </View>
        <If when={!showsToday()}>
          <Button
            testID="agenda-today"
            onPress={() => day.set(today())}
            class="min-h-10 justify-center rounded-full border border-input px-3 active:bg-muted"
          >
            <Text class="text-sm font-semibold text-accent-text">{t("agenda.today")}</Text>
          </Button>
        </If>
        <If when={permissions()?.editCalendar}>
          <Button
            testID="new-booking"
            onPress={() =>
              nav.push({ kind: "newBooking", date: day(), staffId: me()?.staffId ?? undefined })
            }
            class="min-h-10 justify-center rounded-full bg-primary px-4 active:bg-primary-hover"
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("agenda.newBooking")}
            </Text>
          </Button>
        </If>
      </View>
      <If when={canSeeAll() && me()?.staffId}>
        <Segmented
          options={[
            { value: "mine", label: t("agenda.mine") },
            { value: "all", label: t("agenda.everyone") },
          ]}
          value={scope()}
          onChange={(value) => scope.set(value)}
        />
      </If>
    </View>
  );

  // Own time for whoever edits the calendar; anyone's for whoever manages schedules.
  const canBlock = () =>
    permissions()?.editCalendar === true &&
    (Boolean(me()?.staffId) || permissions()?.editSchedules === true);

  const refreshing = () => calendar.loading() && current() !== undefined;
  const refresh = () => calendar.refetch();

  const dayList = (
    <List
      testID="agenda-list"
      each={dayRows()}
      keyExtractor={(row) =>
        row.kind === "appointment" ? row.appointment.id : `blocked-${row.entry.id}`
      }
      estimatedItemSize={84}
      refreshing={refreshing()}
      onRefresh={refresh}
      style={{ flex: 1 }}
      contentClass="p-4 gap-3"
      empty={() => <EmptyState title={t("agenda.emptyTitle")} message={t("agenda.emptyMessage")} />}
    >
      {(row) => (
        <If
          when={row().kind === "blocked"}
          else={card(() => (row() as Extract<DayRow, { kind: "appointment" }>).appointment)}
        >
          <BlockedCard
            entry={(row() as Extract<DayRow, { kind: "blocked" }>).entry}
            staffName={
              effectiveScope() === "all"
                ? staffNames().get((row() as Extract<DayRow, { kind: "blocked" }>).entry.staffId)
                : undefined
            }
          />
        </If>
      )}
    </List>
  );

  const weekList = (
    <List
      testID="agenda-week"
      each={weekRows().rows}
      stickyHeaderIndices={weekRows().headers}
      keyExtractor={(row) =>
        row.kind === "appointment" ? `a-${row.appointment.id}` : `${row.kind}-${row.date}`
      }
      estimatedItemSize={84}
      refreshing={refreshing()}
      onRefresh={refresh}
      style={{ flex: 1 }}
      contentClass="pb-4"
    >
      {(row) => {
        const header = () => row() as Extract<WeekRow, { kind: "day" }>;
        const appointment = () => (row() as Extract<WeekRow, { kind: "appointment" }>).appointment;
        return (
          <If
            when={row().kind === "day"}
            else={
              <If
                when={row().kind === "free"}
                else={<View class="px-4 pb-3">{card(appointment)}</View>}
              >
                <View class="px-4 pb-3">
                  <View class="rounded-(--radius-xl) border border-dashed border-border px-4 py-3">
                    <Text class="text-sm text-muted-foreground">{t("agenda.dayFree")}</Text>
                  </View>
                </View>
              </If>
            }
          >
            <WeekDayHeader
              date={header().date}
              count={header().count}
              today={header().date === today()}
              onPress={() => showDay(header().date)}
            />
          </If>
        );
      }}
    </List>
  );

  return (
    <NavPage
      testID="agenda"
      headerTitle={<PageTitle>{t("tabs.agenda")}</PageTitle>}
      headerClass={PAGE_HEADER}
      headerRight={
        <HeaderActions when={canBlock()}>
          <Button
            testID="block-time"
            accessibilityLabel={t("agenda.blockTime")}
            onPress={() =>
              nav.push({ kind: "blockTime", date: day(), staffId: me()?.staffId ?? undefined })
            }
            class="min-h-11 justify-center rounded-full px-3 active:bg-muted"
          >
            <Text class="text-sm font-semibold text-accent-text">{t("agenda.blockTime")}</Text>
          </Button>
        </HeaderActions>
      }
    >
      <Screen>
        {header}
        <If
          when={!(calendar.error() && !current())}
          else={<ErrorState error={calendar.error()} onRetry={calendar.refetch} />}
        >
          <If when={current()} else={<Loading />}>
            <View testID="agenda-swipe" class="flex-1" {...swipe.panHandlers}>
              <If when={mode() === "week"} else={dayList}>
                {weekList}
              </If>
            </View>
          </If>
        </If>
      </Screen>
    </NavPage>
  );
}

/** What a calendar item shows: the arrows, the month and year, the weekdays (Monday first) and the days. */
function CalendarItem(props: { item: CalendarEntry }) {
  const label = () => {
    const item = props.item;
    const locale = displayLocale();
    switch (item.kind) {
      case "previous":
        return "‹";
      case "next":
        return "›";
      case "weekday":
        // 2026-12-06 is a Sunday, the weekday 0.
        return formatWeekdayInitial(addDays("2026-12-06", item.value), locale);
      case "monthToggle":
      case "month":
        return sentenceCase(
          new Intl.DateTimeFormat(locale, {
            timeZone: "UTC",
            month: item.kind === "month" ? "short" : "long",
          }).format(new Date(Date.UTC(2026, item.value - 1, 1))),
        );
      default:
        return String(item.value);
    }
  };
  return (
    <Text
      class={
        props.item.kind === "weekday"
          ? "text-xs font-semibold text-muted-foreground"
          : props.item.kind === "previous" || props.item.kind === "next"
            ? "text-xl text-foreground"
            : "text-base"
      }
    >
      {label()}
    </Text>
  );
}

/** A day's header in the week view, sticky while its appointments scroll; a press opens the day. */
function WeekDayHeader(props: {
  date: string;
  count: number;
  today: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={`week-day-${props.date}`}
      onPress={props.onPress}
      accessibilityHint={t("agenda.openDay")}
      class="min-h-12 flex-row items-center gap-2 border-b border-border bg-background px-4 pb-2 pt-4 active:bg-muted"
    >
      <Text
        class={`flex-1 text-sm font-semibold ${props.today ? "text-accent-text" : "text-foreground"}`}
      >
        {sentenceCase(formatDay(props.date, displayLocale()))}
      </Text>
      <If when={props.today}>
        <Pill label={t("agenda.today")} tone="accent" />
      </If>
      <If when={props.count > 0}>
        <Text class="text-xs text-muted-foreground">
          {props.count === 1
            ? t("agenda.summaryOne")
            : t("agenda.summaryOther", { count: props.count })}
        </Text>
      </If>
      <Text class="text-2xl text-muted-foreground">›</Text>
    </Button>
  );
}

/** A blocked time of the day: when, why and, seeing everyone, whose. */
function BlockedCard(props: { entry: TimeOff; staffName?: string }) {
  const when = () => {
    const zone = timeZone();
    const { startsAt, endsAt } = props.entry;
    if (dateIn(new Date(startsAt), zone) !== dateIn(new Date(endsAt), zone))
      return t("agenda.allDay");
    const locale = displayLocale();
    return `${formatTime(startsAt, locale, zone)}–${formatTime(endsAt, locale, zone)}`;
  };
  return (
    <View
      testID={`blocked-${props.entry.id}`}
      accessible
      accessibilityLabel={[when(), t("agenda.blocked"), props.entry.reason, props.staffName]
        .filter(Boolean)
        .join(", ")}
      class="flex-row overflow-hidden rounded-(--radius-xl) border border-dashed border-border bg-muted"
    >
      <View class="w-28 justify-center py-3 pl-3">
        <Text class="text-sm font-semibold text-muted-foreground">{when()}</Text>
      </View>
      <View class="flex-1 gap-1 py-3 pr-3">
        <Text class="text-base font-semibold text-foreground">{t("agenda.blocked")}</Text>
        <If when={props.entry.reason}>
          <Text class="text-sm text-muted-foreground line-clamp-2">{props.entry.reason ?? ""}</Text>
        </If>
        <If when={props.staffName}>
          <Text class="text-xs text-muted-foreground">{props.staffName}</Text>
        </If>
      </View>
    </View>
  );
}

function AppointmentCard(props: {
  appointment: CalendarAppointment;
  staffName?: string;
  onPress: () => void;
}) {
  const a = () => props.appointment;
  const color = () => {
    const colors = a().serviceColors;
    const first = a().services[0]?.serviceId;
    return (colors && first && colors[first]) || undefined;
  };
  const cancelled = () => a().status === "cancelled";
  // An online booking waiting for the salon: dashed border and its own pill.
  const awaiting = () => a().status === "booked" && a().approvalState === "pending";
  return (
    <Button
      testID={`appointment-${a().id}`}
      onPress={props.onPress}
      accessibilityLabel={`${formatTime(a().startsAt, displayLocale(), timeZone())}, ${a().clientName}, ${a().serviceNames.join(", ")}, ${awaiting() ? t("approvals.pending") : statusLabel(a().status)}`}
      class={`flex-row overflow-hidden rounded-(--radius-xl) border bg-card active:bg-muted ${awaiting() ? "border-dashed border-warning-fg" : "border-border"}`}
    >
      <View class="w-1.5 bg-primary" style={color() ? { backgroundColor: color() } : undefined} />
      <View class="w-20 items-start gap-0.5 py-3 pl-3">
        <Text
          class={`text-base font-semibold ${cancelled() ? "text-muted-foreground" : "text-foreground"}`}
        >
          {formatTime(a().startsAt, displayLocale(), timeZone())}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {formatDuration(minutesBetween(a().startsAt, a().endsAt))}
        </Text>
      </View>
      <View class="flex-1 gap-1 py-3 pr-3">
        <Text
          class={`text-base font-semibold ${cancelled() ? "text-muted-foreground line-through" : "text-foreground"} line-clamp-1`}
        >
          {a().clientName}
        </Text>
        <Text class="text-sm text-muted-foreground line-clamp-2">
          {a().serviceNames.join(" · ")}
        </Text>
        <View class="flex-row items-center gap-2 pt-1">
          <If when={a().status !== "booked"}>
            <Pill label={statusLabel(a().status)} tone={statusTone(a().status)} />
          </If>
          <If when={awaiting()}>
            <Pill label={t("approvals.pending")} tone="warning" />
          </If>
          <If when={a().overbooked}>
            <Pill label={t("approvals.overbooked")} tone="danger" />
          </If>
          <If when={a().groupBookingId}>
            <Pill label={t("approvals.group")} tone="accent" />
          </If>
          <If when={props.staffName}>
            <Text class="text-xs text-muted-foreground">{props.staffName}</Text>
          </If>
        </View>
      </View>
    </Button>
  );
}
