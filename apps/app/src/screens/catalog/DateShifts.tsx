/**
 * A person's hours on given dates, two weeks at a time: a day can follow the weekly hours, have
 * hours of its own (a late Thursday before Christmas) or be off. A change is reviewed with the
 * API first: bookings left outside and waitlist offers withdrawn are said before it applies.
 */
import type { DateShiftRange } from "@sob/contracts";
import { resource, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { addDays, dateIn, sentenceCase, startOfWeek } from "../../format";
import { ActionButton, Card, EmptyState, ErrorState, Loading, Pill, Segmented } from "../../ui/kit";
import {
  ConflictsNotice,
  confirm,
  FormFailure,
  FormSheet,
  formatShortDay,
  isConflict,
  Notice,
  newKey,
  nextRange,
  Page,
  RangesEditor,
  rangeIssues,
  rangesText,
  saveFailure,
  type TimeRange,
} from "./shared";

const DAYS = 14;
type Mode = "usual" | "custom" | "off";

interface DayView {
  date: string;
  ranges: DateShiftRange[] | null;
  effectiveRanges: DateShiftRange[];
}

export function DateShifts(props: { staffId: string }) {
  const canEdit = () => permissions()?.editSchedules === true;
  const from = signal(startOfWeek(dateIn(new Date(), timeZone())));
  const data = resource(
    () => (canEdit() ? `${props.staffId}:${from()}` : null),
    async () => requireApi().dateShifts.get(props.staffId, from(), addDays(from(), DAYS - 1)),
  );
  const editing = signal<DayView | null>(null);
  const notice = signal<{ text: string; tone: "success" | "warning" } | null>(null);

  const label = () =>
    `${sentenceCase(formatShortDay(from(), displayLocale()))} – ${formatShortDay(addDays(from(), DAYS - 1), displayLocale())}`;

  const move = (days: number) => {
    notice.set(null);
    from.set(addDays(from(), days));
  };

  return (
    <Page testID="catalog-date-shifts" title={t("catalog.shifts.title")}>
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <View class="flex-row items-center gap-2 border-b border-border px-2 py-2">
          <Button
            testID="shifts-previous"
            accessibilityLabel={t("catalog.shifts.previous")}
            onPress={() => move(-DAYS)}
            class="h-12 w-12 items-center justify-center rounded-full active:bg-muted"
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </Button>
          <Text class="flex-1 text-center text-base font-semibold text-foreground">{label()}</Text>
          <Button
            testID="shifts-next"
            accessibilityLabel={t("catalog.shifts.next")}
            onPress={() => move(DAYS)}
            class="h-12 w-12 items-center justify-center rounded-full active:bg-muted"
          >
            <Text class="text-2xl text-foreground">›</Text>
          </Button>
        </View>
        <If
          when={!(data.error() && !data())}
          else={<ErrorState error={data.error()} onRetry={data.refetch} />}
        >
          <If when={data()} else={<Loading />}>
            {(loaded) => (
              <Scroll class="flex-1" contentClass="gap-2 p-4 pb-12">
                <Text class="text-sm text-muted-foreground">{t("catalog.shifts.hint")}</Text>
                <If when={notice()}>
                  <Notice
                    testID="shifts-notice"
                    tone={notice()?.tone}
                    text={notice()?.text ?? ""}
                  />
                </If>
                <ConflictsNotice conflicts={loaded().conflicts} />
                <Card>
                  <Each of={loaded().days}>
                    {(day, index) => (
                      <Button
                        testID={`shifts-day-${day().date}`}
                        onPress={() => {
                          notice.set(null);
                          editing.set(day());
                        }}
                        class={`min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-muted ${index() > 0 ? "border-t border-border" : ""}`}
                      >
                        <View class="flex-1 gap-0.5">
                          <Text class="text-base text-foreground">
                            {sentenceCase(formatShortDay(day().date, displayLocale()))}
                          </Text>
                          <Text class="text-sm text-muted-foreground">
                            {rangesText(day().effectiveRanges)}
                          </Text>
                        </View>
                        <If when={day().ranges !== null}>
                          <Pill
                            tone="accent"
                            label={
                              day().ranges?.length
                                ? t("catalog.shifts.custom")
                                : t("catalog.shifts.off")
                            }
                          />
                        </If>
                        <Text class="text-2xl text-muted-foreground">›</Text>
                      </Button>
                    )}
                  </Each>
                </Card>
              </Scroll>
            )}
          </If>
        </If>
      </If>
      <FormSheet
        open={editing() !== null}
        title={
          editing()
            ? sentenceCase(formatShortDay(editing()?.date ?? "", displayLocale()))
            : t("catalog.shifts.title")
        }
        onClose={() => editing.set(null)}
      >
        <If when={editing()}>
          {(day) => (
            <DayForm
              staffId={props.staffId}
              day={day()}
              onClose={() => editing.set(null)}
              onDone={(text, tone) => {
                editing.set(null);
                notice.set({ text, tone });
                data.refetch();
              }}
            />
          )}
        </If>
      </FormSheet>
    </Page>
  );
}

function DayForm(props: {
  staffId: string;
  day: DayView;
  onClose: () => void;
  onDone: (text: string, tone: "success" | "warning") => void;
}) {
  const mode = signal<Mode>(
    props.day.ranges === null ? "usual" : props.day.ranges.length ? "custom" : "off",
  );
  const ranges = signal<TimeRange[]>(
    (props.day.ranges?.length ? props.day.ranges : props.day.effectiveRanges).map((r) => ({
      start: r.startTime,
      end: r.endTime,
    })),
  );
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const key = newKey();

  async function save() {
    if (busy()) return;
    if (mode() === "custom") {
      if (ranges().length === 0 || rangeIssues(ranges()).some((issue) => issue !== null)) {
        failure.set(t("catalog.hours.invalid"));
        Haptics.notification("error");
        return;
      }
    }
    const next =
      mode() === "usual"
        ? null
        : mode() === "off"
          ? []
          : [...ranges()]
              .sort((a, b) => a.start.localeCompare(b.start))
              .map((r) => ({ startTime: r.start, endTime: r.end }));
    const selection = {
      mode: "edit" as const,
      changes: [{ date: props.day.date, ranges: next }],
    };
    busy.set(true);
    failure.set(null);
    try {
      const client = requireApi();
      const review = await client.dateShifts.preview(props.staffId, selection);
      if (review.conflicts.length > 0 || review.withdrawnOffers > 0) {
        const parts = [
          review.conflicts.length
            ? t("catalog.shifts.reviewConflicts", { count: review.conflicts.length })
            : "",
          review.withdrawnOffers
            ? t("catalog.shifts.reviewOffers", { count: review.withdrawnOffers })
            : "",
        ].filter(Boolean);
        const ok = await confirm({
          title: t("catalog.shifts.reviewTitle"),
          description: parts.join(" "),
          action: t("catalog.shifts.apply"),
        });
        if (!ok) return;
      }
      const result = await client.dateShifts.apply(props.staffId, {
        selection,
        reviewHash: review.reviewHash,
        idempotencyKey: key,
      });
      Haptics.notification(result.conflicts.length ? "warning" : "success");
      props.onDone(t("catalog.shifts.saved"), result.conflicts.length ? "warning" : "success");
    } catch (error) {
      Haptics.notification("error");
      if (isConflict(error)) props.onDone(t("errors.conflict"), "warning");
      else failure.set(saveFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <Segmented<Mode>
        options={[
          { value: "usual", label: t("catalog.shifts.usual") },
          { value: "custom", label: t("catalog.shifts.custom") },
          { value: "off", label: t("catalog.shifts.off") },
        ]}
        value={mode()}
        onChange={(value) => {
          mode.set(value);
          if (value === "custom" && ranges().length === 0) ranges.set([nextRange([])]);
        }}
      />
      <Text class="text-sm text-muted-foreground">
        {mode() === "usual"
          ? t("catalog.shifts.usualHint")
          : mode() === "off"
            ? t("catalog.shifts.offHint")
            : t("catalog.shifts.customHint")}
      </Text>
      <If when={mode() === "custom"}>
        <RangesEditor
          testID="shifts-range"
          ranges={ranges()}
          onChange={(next) => ranges.set(next)}
        />
      </If>
      <FormFailure text={failure()} />
      <ActionButton
        testID="shifts-save"
        label={t("catalog.save")}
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
