/**
 * A person's time off ahead: whole days (holidays, a course) or a few hours (a doctor's visit).
 * Adding one never cancels bookings: those that fall inside are listed for the team to move.
 * Busy time copied from an external calendar shows here but is changed in that calendar.
 */
import type { ScheduleConflict, TimeOff } from "@sob/contracts";
import { computed, List, resource, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { addDays, dateIn, sentenceCase } from "../../format";
import {
  ActionButton,
  EmptyState,
  ErrorState,
  Loading,
  Pill,
  Segmented,
  HeaderActions,
} from "../../ui/kit";
import {
  AddButton,
  ConflictsNotice,
  confirm,
  DateChoice,
  Field,
  FormFailure,
  FormSheet,
  formatShortDay,
  Notice,
  Page,
  saveFailure,
  TextField,
  TimeChoice,
  timeIn,
  zonedInstant,
} from "./shared";

type Kind = "days" | "hours";

/** "Lun, 14 dic – mié, 16 dic", "Lun, 14 dic" or "Lun, 14 dic · 10:00–12:00", in the salon's zone. */
export function timeOffText(entry: Pick<TimeOff, "startsAt" | "endsAt">, zone: string): string {
  const locale = displayLocale();
  const startDay = dateIn(new Date(entry.startsAt), zone);
  const endDay = dateIn(new Date(entry.endsAt), zone);
  const startTime = timeIn(entry.startsAt, zone);
  const endTime = timeIn(entry.endsAt, zone);
  const day = (date: string) => sentenceCase(formatShortDay(date, locale));
  if (startTime === "00:00" && endTime === "00:00") {
    const lastDay = addDays(endDay, -1);
    return lastDay <= startDay
      ? day(startDay)
      : `${day(startDay)} – ${formatShortDay(lastDay, locale)}`;
  }
  if (startDay === endDay) return `${day(startDay)} · ${startTime}–${endTime}`;
  return `${day(startDay)} ${startTime} – ${formatShortDay(endDay, locale)} ${endTime}`;
}

export function TimeOffPage(props: { staffId: string }) {
  // Time off is the calendar's: the API lets editCalendar users manage their own.
  const canEdit = () => permissions()?.editSchedules === true;
  const revision = signal(0);
  const list = resource(
    () => (canEdit() ? `${props.staffId}:${revision()}` : null),
    async () => {
      const from = new Date().toISOString();
      return (await requireApi().admin.staff.timeOff(props.staffId, { from })).timeOff;
    },
  );
  const sorted = computed(() =>
    [...(list() ?? [])].sort((a, b) => a.startsAt.localeCompare(b.startsAt)),
  );
  const adding = signal(false);
  const conflicts = signal<ScheduleConflict[]>([]);
  const notice = signal<string | null>(null);
  const deleting = signal<string | null>(null);
  const failure = signal<string | null>(null);

  async function remove(entry: TimeOff) {
    if (deleting()) return;
    const ok = await confirm({
      title: t("catalog.timeOff.deleteTitle"),
      description: timeOffText(entry, timeZone()),
      action: t("catalog.timeOff.delete"),
      destructive: true,
    });
    if (!ok) return;
    deleting.set(entry.id);
    failure.set(null);
    notice.set(null);
    try {
      await requireApi().admin.staff.deleteTimeOff(props.staffId, entry.id);
      Haptics.notification("success");
      conflicts.set([]);
      notice.set(t("catalog.timeOff.deleted"));
      revision.set(revision() + 1);
    } catch (error) {
      Haptics.notification("error");
      failure.set(saveFailure(error));
      list.refetch();
    } finally {
      deleting.set(null);
    }
  }

  return (
    <Page
      testID="catalog-time-off"
      title={t("catalog.timeOff.title")}
      right={
        <HeaderActions when={canEdit()}>
          <AddButton
            testID="time-off-add"
            label={t("catalog.timeOff.add")}
            onPress={() => {
              notice.set(null);
              adding.set(true);
            }}
          />
        </HeaderActions>
      }
    >
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <If
          when={!(list.error() && !list())}
          else={<ErrorState error={list.error()} onRetry={list.refetch} />}
        >
          <View class="gap-2 px-4 pt-3">
            <If when={notice()}>
              <Notice testID="time-off-notice" text={notice() ?? ""} />
            </If>
            <ConflictsNotice testID="time-off-conflicts" conflicts={conflicts()} />
            <FormFailure text={failure()} />
          </View>
          <If when={list()} else={<Loading />}>
            <List
              testID="time-off-list"
              each={sorted()}
              keyExtractor={(entry) => entry.id}
              estimatedItemSize={64}
              refreshing={list.loading() && list() !== undefined}
              onRefresh={list.refetch}
              style={{ flex: 1 }}
              contentClass="px-4 pb-8 pt-2"
              empty={() => (
                <EmptyState
                  title={t("catalog.timeOff.emptyTitle")}
                  message={t("catalog.timeOff.emptyMessage")}
                  action={
                    <ActionButton
                      tone="secondary"
                      label={t("catalog.timeOff.add")}
                      onPress={() => adding.set(true)}
                    />
                  }
                />
              )}
            >
              {(entry) => (
                <View
                  testID={`time-off-${entry().id}`}
                  class="min-h-16 flex-row items-center gap-3 border-b border-border py-3"
                >
                  <View class="flex-1 gap-1">
                    <Text class="text-base font-medium text-foreground">
                      {timeOffText(entry(), timeZone())}
                    </Text>
                    <If when={entry().reason}>
                      <Text class="text-sm text-muted-foreground">{entry().reason ?? ""}</Text>
                    </If>
                    <If when={entry().external}>
                      <Pill label={t("catalog.timeOff.external")} />
                    </If>
                  </View>
                  <If when={!entry().external}>
                    <Button
                      testID={`time-off-delete-${entry().id}`}
                      accessibilityLabel={t("catalog.timeOff.delete")}
                      busy={deleting() === entry().id}
                      disabled={deleting() !== null}
                      onPress={() => void remove(entry())}
                      class="h-12 min-w-12 items-center justify-center rounded-full px-3 active:bg-muted disabled:opacity-50"
                    >
                      <Text class="text-sm font-semibold text-danger-fg">
                        {t("catalog.timeOff.delete")}
                      </Text>
                    </Button>
                  </If>
                </View>
              )}
            </List>
          </If>
        </If>
      </If>
      <FormSheet
        open={adding()}
        title={t("catalog.timeOff.newTitle")}
        onClose={() => adding.set(false)}
      >
        <If when={adding()}>
          <TimeOffForm
            staffId={props.staffId}
            onClose={() => adding.set(false)}
            onSaved={(found) => {
              adding.set(false);
              conflicts.set(found);
              notice.set(t("catalog.timeOff.saved"));
              revision.set(revision() + 1);
            }}
          />
        </If>
      </FormSheet>
    </Page>
  );
}

function TimeOffForm(props: {
  staffId: string;
  onClose: () => void;
  onSaved: (conflicts: ScheduleConflict[]) => void;
}) {
  const today = dateIn(new Date(), timeZone());
  const kind = signal<Kind>("days");
  const from = signal(today);
  const to = signal(today);
  const start = signal("10:00");
  const end = signal("12:00");
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);

  /** The range to send, or why it cannot be. */
  function range(): { startsAt: string; endsAt: string } | string {
    const zone = timeZone();
    if (kind() === "days") {
      if (to() < from()) return t("catalog.timeOff.orderDays");
      return {
        startsAt: zonedInstant(from(), "00:00", zone),
        endsAt: zonedInstant(addDays(to(), 1), "00:00", zone),
      };
    }
    if (start() >= end()) return t("catalog.timeOff.orderHours");
    return {
      startsAt: zonedInstant(from(), start(), zone),
      endsAt: zonedInstant(from(), end(), zone),
    };
  }

  async function save() {
    if (busy()) return;
    const chosen = range();
    if (typeof chosen === "string") {
      failure.set(chosen);
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    try {
      const saved = await requireApi().admin.staff.createTimeOff(props.staffId, {
        ...chosen,
        ...(reason().trim() ? { reason: reason().trim() } : {}),
      });
      Haptics.notification(saved.conflicts.length ? "warning" : "success");
      props.onSaved(saved.conflicts);
    } catch (error) {
      Haptics.notification("error");
      failure.set(saveFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <Segmented<Kind>
        options={[
          { value: "days", label: t("catalog.timeOff.days") },
          { value: "hours", label: t("catalog.timeOff.hours") },
        ]}
        value={kind()}
        onChange={(value) => kind.set(value)}
      />
      <Field label={kind() === "days" ? t("catalog.timeOff.from") : t("catalog.timeOff.day")}>
        <DateChoice
          testID="time-off-from"
          label={t("catalog.timeOff.from")}
          value={from()}
          min={today}
          onChange={(date) => {
            from.set(date);
            if (to() < date) to.set(date);
          }}
        />
      </Field>
      <If
        when={kind() === "days"}
        else={
          <View class="flex-row items-center gap-3">
            <TimeChoice
              testID="time-off-start"
              label={t("catalog.hours.from")}
              value={start()}
              invalid={start() >= end()}
              onChange={(value) => start.set(value)}
            />
            <Text class="text-base text-muted-foreground">–</Text>
            <TimeChoice
              testID="time-off-end"
              label={t("catalog.hours.to")}
              value={end()}
              invalid={start() >= end()}
              onChange={(value) => end.set(value)}
            />
          </View>
        }
      >
        <Field label={t("catalog.timeOff.to")}>
          <DateChoice
            testID="time-off-to"
            label={t("catalog.timeOff.to")}
            value={to()}
            min={from()}
            onChange={(date) => to.set(date)}
          />
        </Field>
      </If>
      <TextField
        testID="time-off-reason"
        label={t("catalog.timeOff.reason")}
        value={reason()}
        onChange={(value) => reason.set(value)}
        placeholder={t("catalog.timeOff.reasonPlaceholder")}
        maxLength={500}
      />
      <FormFailure text={failure()} />
      <ActionButton
        testID="time-off-save"
        label={t("catalog.timeOff.save")}
        busy={busy()}
        onPress={() => void save()}
      />
      <ActionButton
        tone="ghost"
        label={t("common.cancel")}
        disabled={busy()}
        onPress={props.onClose}
      />
    </View>
  );
}
