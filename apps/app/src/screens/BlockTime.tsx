/**
 * A time of a day nobody can book: a professional's time off for a few hours (a course, a
 * meeting), made from the agenda. Appointments already inside it stay; they are listed to move.
 */
import type { ScheduleConflict } from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { api, requireApi } from "../data/api";
import { appointmentsChanged } from "../data/changes";
import { me, permissions, timeZone } from "../data/workspace";
import { dateIn } from "../format";
import { useNav } from "../nav";
import { ActionButton } from "../ui/kit";
import { StaffChips } from "./booking/parts";
import {
  ConflictsNotice,
  DateChoice,
  Field,
  FormFailure,
  Page,
  saveFailure,
  TextField,
  TimeChoice,
  zonedInstant,
} from "./catalog/shared";

export function BlockTime(props: { date?: string; staffId?: string }) {
  const nav = useNav();
  const today = dateIn(new Date(), timeZone());
  // Others' time is blocked by who manages schedules; anyone else blocks their own.
  const canPickStaff = () => permissions()?.editSchedules === true;
  const staff = resource(
    () => (canPickStaff() ? api() : null),
    (client, { signal: abort }) => client.staff(false, abort),
  );
  const choices = computed(() => (canPickStaff() ? (staff()?.staff ?? []) : []));
  const staffChoice = signal<string | null>(props.staffId ?? null);
  const staffId = computed(() => {
    if (!canPickStaff()) return me()?.staffId ?? null;
    const chosen = staffChoice();
    if (chosen && choices().some((member) => member.id === chosen)) return chosen;
    return choices().length === 1 ? (choices()[0]?.id ?? null) : null;
  });

  const date = signal(props.date && props.date >= today ? props.date : today);
  const start = signal("10:00");
  const end = signal("11:00");
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const conflicts = signal<ScheduleConflict[]>([]);

  async function save() {
    const id = staffId();
    if (busy() || !id) return;
    if (start() >= end()) {
      failure.set(t("catalog.timeOff.orderHours"));
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    try {
      const zone = timeZone();
      const note = reason().trim();
      const saved = await requireApi().admin.staff.createTimeOff(id, {
        startsAt: zonedInstant(date(), start(), zone),
        endsAt: zonedInstant(date(), end(), zone),
        ...(note ? { reason: note } : {}),
      });
      appointmentsChanged();
      if (saved.conflicts.length > 0) {
        // Stay to show which appointments fall inside; "Done" goes back.
        Haptics.notification("warning");
        conflicts.set(saved.conflicts);
        return;
      }
      Haptics.notification("success");
      nav.pop();
    } catch (error) {
      Haptics.notification("error");
      failure.set(saveFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Page testID="block-time-page" title={t("agenda.block.title")}>
      <Scroll class="flex-1" contentClass="gap-4 p-4 pb-10" keyboardDismissMode="interactive">
        <Text class="text-sm text-muted-foreground">{t("agenda.block.intro")}</Text>
        <If when={canPickStaff()}>
          <Field label={t("agenda.block.staff")}>
            <StaffChips
              staff={choices()}
              value={staffId()}
              onChange={(id) => {
                staffChoice.set(id);
                Haptics.selection();
              }}
            />
          </Field>
        </If>
        <Field label={t("agenda.block.day")}>
          <DateChoice
            testID="block-day"
            label={t("agenda.block.day")}
            value={date()}
            min={today}
            onChange={(value) => date.set(value)}
          />
        </Field>
        <Field label={t("agenda.block.time")}>
          <View class="flex-row items-center gap-3">
            <TimeChoice
              testID="block-start"
              label={t("catalog.hours.from")}
              value={start()}
              invalid={start() >= end()}
              onChange={(value) => start.set(value)}
            />
            <Text class="text-base text-muted-foreground">–</Text>
            <TimeChoice
              testID="block-end"
              label={t("catalog.hours.to")}
              value={end()}
              invalid={start() >= end()}
              onChange={(value) => end.set(value)}
            />
          </View>
        </Field>
        <TextField
          testID="block-reason"
          label={t("agenda.block.reason")}
          value={reason()}
          onChange={(value) => reason.set(value)}
          placeholder={t("agenda.block.reasonPlaceholder")}
          maxLength={500}
        />
        <FormFailure text={failure()} />
        <If
          when={conflicts().length > 0}
          else={
            <ActionButton
              testID="block-save"
              label={t("agenda.block.save")}
              busy={busy()}
              disabled={!staffId()}
              onPress={() => void save()}
            />
          }
        >
          <ConflictsNotice testID="block-conflicts" conflicts={conflicts()} />
          <ActionButton
            testID="block-done"
            label={t("agenda.block.done")}
            onPress={() => nav.pop()}
          />
        </If>
      </Scroll>
    </Page>
  );
}
