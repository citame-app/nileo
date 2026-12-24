/**
 * A person's weekly hours, Monday first: each day on or off, with one range or several (a split
 * shift), and a way to copy a day to the others. Saving replaces the whole week; bookings that
 * fall outside the new hours stay, and the page lists them so the team can move them.
 */
import type { ScheduleConflict, WorkingHoursResponse } from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import { ActionButton, Card, EmptyState, ErrorState, Loading } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import {
  ConflictsNotice,
  FormFailure,
  isConflict,
  Notice,
  nextRange,
  Page,
  RangesEditor,
  rangeIssues,
  rangesText,
  saveFailure,
  type TimeRange,
  WEEK,
  weekdayName,
} from "./shared";

type Day = { on: boolean; ranges: TimeRange[] };
export type Week = Record<number, Day>;

/** The week as the editor holds it, from the API's ranges. */
export function weekOf(hours: WorkingHoursResponse["hours"]): Week {
  const week: Week = {};
  for (const weekday of WEEK) {
    const ranges = hours
      .filter((h) => h.weekday === weekday)
      .sort((a, b) => a.startTime.localeCompare(b.startTime))
      .map((h) => ({ start: h.startTime, end: h.endTime }));
    week[weekday] = { on: ranges.length > 0, ranges };
  }
  return week;
}

/** The week as the API takes it: the ranges of the days that are on. */
export function hoursOf(week: Week) {
  return WEEK.flatMap((weekday) => {
    const day = week[weekday];
    if (!day?.on) return [];
    return [...day.ranges]
      .sort((a, b) => a.start.localeCompare(b.start))
      .map((r) => ({ weekday, startTime: r.start, endTime: r.end }));
  });
}

export function WorkingHours(props: { staffId: string }) {
  const canEdit = () => permissions()?.editSchedules === true;
  const draft = signal<Week | null>(null);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const notice = signal<"saved" | "conflict" | null>(null);
  const conflicts = signal<ScheduleConflict[]>([]);
  // The draft starts from what loads first, and again after someone else's change.
  let resetOnLoad = true;

  const loaded = resource(
    () => (canEdit() ? props.staffId : null),
    async (id) => {
      const response = await requireApi().admin.staff.workingHours(id);
      if (resetOnLoad) {
        resetOnLoad = false;
        draft.set(weekOf(response.hours));
      }
      return response;
    },
  );
  const staffName = resource(
    () => (canEdit() ? props.staffId : null),
    async (id) =>
      (await requireApi().admin.staff.list()).staff.find((m) => m.id === id)?.displayName,
  );

  const dirty = computed(() => {
    const week = draft();
    const current = loaded();
    return (
      week !== null &&
      current !== undefined &&
      JSON.stringify(hoursOf(week)) !== JSON.stringify(hoursOf(weekOf(current.hours)))
    );
  });
  const invalid = computed(() => {
    const week = draft();
    if (!week) return false;
    return WEEK.some((weekday) => {
      const day = week[weekday];
      return day?.on && rangeIssues(day.ranges).some((issue) => issue !== null);
    });
  });

  const setDay = (weekday: number, day: Day) => {
    const week = draft();
    if (!week) return;
    notice.set(null);
    draft.set({ ...week, [weekday]: day });
  };

  function switchDay(weekday: number, on: boolean) {
    const day = draft()?.[weekday];
    if (!day) return;
    setDay(weekday, {
      on,
      ranges: on && day.ranges.length === 0 ? [nextRange([])] : day.ranges,
    });
  }

  /** Copies a day's ranges to every other day that is on. */
  function copyToOthers(weekday: number) {
    const week = draft();
    const source = week?.[weekday];
    if (!week || !source) return;
    const next: Week = { ...week };
    for (const other of WEEK) {
      const day = week[other];
      if (other !== weekday && day?.on) next[other] = { on: true, ranges: [...source.ranges] };
    }
    notice.set(null);
    draft.set(next);
    Haptics.selection();
  }

  async function save() {
    const week = draft();
    const current = loaded();
    if (!week || !current || busy()) return;
    if (invalid()) {
      failure.set(t("catalog.hours.invalid"));
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    notice.set(null);
    try {
      const saved = await requireApi().admin.staff.setWorkingHours(props.staffId, {
        hours: hoursOf(week),
        ...(current.revision ? { expectedRevision: current.revision } : {}),
      });
      Haptics.notification("success");
      loaded.mutate(saved);
      draft.set(weekOf(saved.hours));
      conflicts.set(saved.conflicts);
      notice.set("saved");
    } catch (error) {
      Haptics.notification("error");
      if (isConflict(error)) {
        resetOnLoad = true;
        notice.set("conflict");
        loaded.refetch();
      } else failure.set(saveFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Page
      testID="catalog-hours"
      title={
        staffName()
          ? t("catalog.hours.titleOf", { name: staffName() ?? "" })
          : t("catalog.hours.title")
      }
    >
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <If
          when={!(loaded.error() && !loaded())}
          else={<ErrorState error={loaded.error()} onRetry={loaded.refetch} />}
        >
          <If when={draft()} else={<Loading />}>
            {(week) => (
              <Scroll
                class="flex-1"
                contentClass="gap-3 p-4 pb-12"
                keyboardShouldPersistTaps="handled"
              >
                <Text class="text-sm text-muted-foreground">{t("catalog.hours.hint")}</Text>
                <Each of={WEEK}>
                  {(weekday) => (
                    <DayCard
                      weekday={weekday()}
                      day={week()[weekday()] ?? { on: false, ranges: [] }}
                      onSwitch={(on) => switchDay(weekday(), on)}
                      onRanges={(ranges) => setDay(weekday(), { on: true, ranges })}
                      onCopy={() => copyToOthers(weekday())}
                    />
                  )}
                </Each>
                <If when={notice()}>
                  <Notice
                    testID="hours-notice"
                    tone={notice() === "conflict" ? "warning" : "success"}
                    text={notice() === "conflict" ? t("errors.conflict") : t("catalog.hours.saved")}
                  />
                </If>
                <ConflictsNotice testID="hours-conflicts" conflicts={conflicts()} />
                <FormFailure text={failure()} />
                <ActionButton
                  testID="hours-save"
                  label={t("catalog.hours.save")}
                  busy={busy()}
                  disabled={!dirty() || invalid()}
                  onPress={() => void save()}
                />
              </Scroll>
            )}
          </If>
        </If>
      </If>
    </Page>
  );
}

function DayCard(props: {
  weekday: number;
  day: Day;
  onSwitch: (on: boolean) => void;
  onRanges: (ranges: TimeRange[]) => void;
  onCopy: () => void;
}) {
  const summary = () =>
    props.day.on
      ? rangesText(props.day.ranges.map((r) => ({ startTime: r.start, endTime: r.end })))
      : t("catalog.hours.dayOff");
  return (
    <Card>
      <Toggle
        testID={`hours-day-${props.weekday}`}
        label={weekdayName(props.weekday)}
        hint={summary()}
        checked={props.day.on}
        onChange={props.onSwitch}
      />
      <If when={props.day.on}>
        <View class="gap-2 border-t border-border px-4 pb-3 pt-3">
          <RangesEditor
            testID={`hours-${props.weekday}`}
            ranges={props.day.ranges}
            onChange={(ranges) => (ranges.length ? props.onRanges(ranges) : props.onSwitch(false))}
          />
          <Button
            testID={`hours-copy-${props.weekday}`}
            onPress={props.onCopy}
            class="min-h-11 flex-row items-center self-start rounded-(--radius-lg) px-2 active:bg-muted"
          >
            <Text class="text-sm text-muted-foreground">{t("catalog.hours.copy")}</Text>
          </Button>
        </View>
      </If>
    </Card>
  );
}
