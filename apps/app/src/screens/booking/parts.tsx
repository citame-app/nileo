/**
 * Pieces the new-booking and reschedule pages share: the strip of days, the grid of free
 * times, the professional chips and how a failed booking is explained.
 */
import { ApiError } from "@sob/api-client";
import type { Slot } from "@sob/contracts";
import type { JSX } from "nsh";
import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { addDays, dateIn, formatTime, sentenceCase, startOfDay, startOfWeek } from "../../format";
import { ActionButton, failureText } from "../../ui/kit";
import { DateChoice } from "../catalog/shared";

/** One week of shortcuts, with a calendar for any other date. */
const DAYS = 7;

/** A choice drawn as a rounded chip: a time, a day, a professional. */
export function Chip(props: {
  selected: boolean;
  onPress: () => void;
  testID?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  class?: string;
  children: JSX.Element;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      role="radio"
      selected={props.selected}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`min-h-12 items-center justify-center rounded-(--radius-lg) border px-4 py-2 disabled:opacity-40 ${
        props.selected
          ? "border-primary bg-primary active:bg-primary-hover"
          : "border-input bg-card active:bg-muted"
      } ${props.class ?? ""}`}
    >
      {props.children}
    </Button>
  );
}

function chipText(selected: boolean) {
  return selected ? "text-primary-foreground" : "text-foreground";
}

const dayName = (date: string) => {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const at = new Date(Date.UTC(year, month - 1, day));
  const weekday = new Intl.DateTimeFormat(displayLocale(), {
    timeZone: "UTC",
    weekday: "short",
  }).format(at);
  const dayMonth = new Intl.DateTimeFormat(displayLocale(), {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
  }).format(at);
  return { weekday: sentenceCase(weekday.replace(".", "")), dayMonth: dayMonth.replace(".", "") };
};

/** The salon's today. */
export const salonToday = () => dateIn(new Date(), timeZone());

/** Keep today's shortcuts stable and show the selected date after a calendar jump. */
export function DayStrip(props: { value: string; onChange: (date: string) => void }) {
  const today = salonToday();
  const tomorrow = addDays(today, 1);
  const days = () => {
    const first =
      props.value < today || props.value >= addDays(today, DAYS) ? startOfWeek(props.value) : today;
    return Array.from({ length: DAYS }, (_, i) => addDays(first, i));
  };
  function choose(day: string) {
    if (day !== props.value) props.onChange(day);
  }
  const label = (date: string) => {
    if (date === today) return t("booking.today");
    if (date === tomorrow) return t("booking.tomorrow");
    return dayName(date).weekday;
  };
  return (
    <View class="gap-2 pb-3">
      <DateChoice
        testID="booking-date"
        label={t("agenda.pickDate")}
        value={props.value}
        onChange={choose}
        min={today}
      />
      <View class="-mx-4">
        <Scroll horizontal scrollbar={false} contentClass="flex-row gap-2 px-4 py-1">
          <Each of={days()}>
            {(date) => (
              <Chip
                testID={`day-${date()}`}
                selected={props.value === date()}
                disabled={date() < today}
                onPress={() => choose(date())}
                accessibilityLabel={`${label(date())}, ${dayName(date()).dayMonth}`}
                class="w-20 px-2"
              >
                <Text
                  class={`text-xs font-semibold ${props.value === date() ? "text-primary-foreground" : "text-muted-foreground"}`}
                >
                  {label(date())}
                </Text>
                <Text class={`text-sm font-semibold ${chipText(props.value === date())}`}>
                  {dayName(date()).dayMonth}
                </Text>
              </Chip>
            )}
          </Each>
        </Scroll>
      </View>
    </View>
  );
}

/** One start time per instant (several professionals may offer the same one). */
export function uniqueSlots(slots: readonly Slot[], staffId?: string | null): Slot[] {
  const seen = new Set<string>();
  const out: Slot[] = [];
  for (const slot of slots) {
    if (staffId && slot.staffId !== staffId) continue;
    if (seen.has(slot.startsAt)) continue;
    seen.add(slot.startsAt);
    out.push(slot);
  }
  return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

/** Above this many free times the hour is chosen first, so the main button stays within reach. */
const MANY_SLOTS = 24;

/** The hour the salon's clock shows at `startsAt`. */
const slotHour = (startsAt: string) => Math.floor(wallMinutes(new Date(startsAt), timeZone()) / 60);

function hourLabel(startsAt: string) {
  const hour = new Intl.DateTimeFormat(displayLocale(), {
    timeZone: timeZone(),
    hour: "numeric",
  }).format(new Date(startsAt));
  return /^\d+$/.test(hour) ? `${hour} h` : hour;
}

/** The free times of a day as tappable chips, or why there are none. */
export function SlotGrid(props: {
  slots: Slot[] | undefined;
  loading: boolean;
  error: unknown;
  selected: string | null;
  onSelect: (slot: Slot) => void;
  onRetry: () => void;
  onNextDay: () => void;
  /** The appointment's own time, when moving one: marked and not offered again. */
  current?: string;
}) {
  const time = (slot: Slot) => formatTime(slot.startsAt, displayLocale(), timeZone());
  const pickedHour = signal<number | null>(null);
  /** The first free time of every hour, only when there are too many times to show at once. */
  const hours = computed(() => {
    const slots = props.slots ?? [];
    if (slots.length <= MANY_SLOTS) return [];
    const first = new Map<number, string>();
    for (const slot of slots) {
      const hour = slotHour(slot.startsAt);
      if (!first.has(hour)) first.set(hour, slot.startsAt);
    }
    return [...first].map(([hour, startsAt]) => ({ hour, label: hourLabel(startsAt) }));
  });
  const hour = () => {
    const offered = (wanted: number | null) => hours().some((entry) => entry.hour === wanted);
    const picked = pickedHour();
    if (offered(picked)) return picked;
    const chosen = props.selected ? slotHour(props.selected) : null;
    return offered(chosen) ? chosen : (hours()[0]?.hour ?? null);
  };
  const shown = computed(() => {
    const slots = props.slots ?? [];
    if (hours().length === 0) return slots;
    const wanted = hour();
    return slots.filter((slot) => slotHour(slot.startsAt) === wanted);
  });
  return (
    <If
      when={props.slots}
      else={
        <If
          when={props.error}
          else={<Text class="px-1 py-4 text-sm text-muted-foreground">{t("common.loading")}</Text>}
        >
          <View class="gap-3 py-2">
            <Text class="px-1 text-sm text-danger-fg">{failureText(props.error)}</Text>
            <ActionButton tone="secondary" label={t("common.retry")} onPress={props.onRetry} />
          </View>
        </If>
      }
    >
      {(slots) => (
        <If
          when={slots().length > 0}
          else={
            <View class="items-start gap-3 rounded-(--radius-xl) border border-border bg-card p-4">
              <Text class="text-base text-foreground">{t("booking.noSlots")}</Text>
              <ActionButton
                testID="next-day"
                tone="secondary"
                label={t("booking.nextDay")}
                onPress={props.onNextDay}
              />
            </View>
          }
        >
          <If when={hours().length > 0}>
            <View class="-mx-4 pb-3">
              <Scroll horizontal scrollbar={false} contentClass="flex-row gap-2 px-4 py-1">
                <Each of={hours()}>
                  {(entry) => (
                    <Chip
                      testID={`hour-${entry().hour}`}
                      selected={hour() === entry().hour}
                      onPress={() => pickedHour.set(entry().hour)}
                    >
                      <Text class={`text-sm font-semibold ${chipText(hour() === entry().hour)}`}>
                        {entry().label}
                      </Text>
                    </Chip>
                  )}
                </Each>
              </Scroll>
            </View>
          </If>
          <View
            class={`flex-row flex-wrap gap-2 ${props.loading ? "opacity-60" : ""}`}
            role="radiogroup"
          >
            <Each of={shown()}>
              {(slot) => (
                <Chip
                  testID={`slot-${time(slot())}`}
                  selected={props.selected === slot().startsAt}
                  disabled={props.current === slot().startsAt}
                  onPress={() => props.onSelect(slot())}
                  class="w-[22%] px-1"
                >
                  <Text
                    class={`text-base font-semibold ${chipText(props.selected === slot().startsAt)}`}
                  >
                    {time(slot())}
                  </Text>
                  <If when={props.current === slot().startsAt}>
                    <Text class="text-xs text-muted-foreground">{t("booking.current")}</Text>
                  </If>
                </Chip>
              )}
            </Each>
          </View>
        </If>
      )}
    </If>
  );
}

/** The professionals to choose from, as chips. */
export function StaffChips(props: {
  staff: readonly { id: string; displayName: string }[];
  value: string | null;
  onChange: (id: string) => void;
}) {
  return (
    <View class="flex-row flex-wrap gap-2" role="radiogroup">
      <Each of={props.staff}>
        {(member) => (
          <Chip
            testID={`staff-${member().id}`}
            selected={props.value === member().id}
            onPress={() => props.onChange(member().id)}
          >
            <Text class={`text-base font-semibold ${chipText(props.value === member().id)}`}>
              {member().displayName}
            </Text>
          </Chip>
        )}
      </Each>
    </View>
  );
}

/** A message the screen shows above its main button. */
export function Notice(props: { text: string; tone?: "danger" | "warning" }) {
  const danger = () => (props.tone ?? "danger") === "danger";
  return (
    <View
      class={`rounded-(--radius-lg) p-3 ${danger() ? "bg-danger-soft" : "bg-warning-soft"}`}
      accessibilityLiveRegion="assertive"
    >
      <Text class={`text-sm ${danger() ? "text-danger-fg" : "text-warning-fg"}`}>{props.text}</Text>
    </View>
  );
}

export type BookingProblem = "slot" | "price" | "conflict" | "other";

/** What a failed booking or move means for the screen, and how it is said. */
export function bookingProblem(error: unknown): { kind: BookingProblem; message: string } {
  if (error instanceof ApiError) {
    if (error.code === "slot_taken" || error.code === "slot_unavailable")
      return { kind: "slot", message: t("booking.slotGone") };
    if (error.code === "peak_price_changed")
      return { kind: "price", message: t("booking.priceChanged") };
    if (error.code === "intake_required")
      return { kind: "other", message: t("booking.intakeRequired") };
    if (error.code === "version_conflict") return { kind: "conflict", message: failureText(error) };
  }
  return { kind: "other", message: failureText(error) };
}

/** `value` once it has stopped changing for `ms`. */
export function debounced(value: () => string, ms = 300) {
  const settled = signal(value());
  effect(() => {
    const next = value();
    const id = setTimeout(() => settled.set(next), ms);
    cleanup(() => clearTimeout(id));
  });
  return settled;
}

/** The minutes past midnight the salon's clock shows at `instant`. */
function wallMinutes(instant: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return part("hour") * 60 + part("minute");
}

/**
 * The instant the salon's clock shows `time` ("10:30", "9.15") on its day `date`; null when the
 * text is not a time of day.
 */
export function zonedStart(date: string, time: string, zone: string): string | null {
  const match = /^(\d{1,2})[:.h](\d{2})$/.exec(time.trim());
  if (!match) return null;
  const wanted = Number(match[1]) * 60 + Number(match[2]);
  if (Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  let at = startOfDay(date, zone).getTime() + wanted * 60_000;
  // On a short day the first estimate can already be past midnight.
  for (let i = 0; i < 3; i++) {
    const instant = new Date(at);
    const day = dateIn(instant, zone);
    const dayOffset = day === date ? 0 : day > date ? 1440 : -1440;
    const diff = wanted - (wallMinutes(instant, zone) + dayOffset);
    if (diff === 0) return instant.toISOString();
    at += diff * 60_000;
  }
  // Missing wall times oscillate across the daylight-saving gap.
  return null;
}
