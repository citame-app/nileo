/**
 * What the catalog's pages share: form fields, choices of a time or a date, prices and minutes as
 * people type them, the salon's wall-clock times as instants, and a confirmation before a change.
 */
import { ApiError } from "@sob/api-client";
import type { ScheduleConflict } from "@sob/contracts";
import { type JSX, Scroll, signal, Text, View } from "nsh";
import {
  AlertDialog,
  Button,
  type CalendarEntry,
  DatePicker,
  Input,
  NavPage,
  Sheet,
} from "nsh/base";
import { t } from "nsh/i18n";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { addDays, formatDateTime, formatWeekdayInitial, sentenceCase } from "../../format";
import { ActionButton, failureText, PAGE_HEADER, PageTitle } from "../../ui/kit";

/** Bumped after a save, so the lists that show what changed load again. */
export const catalogRevision = signal(0);
export const catalogChanged = () => catalogRevision.set(catalogRevision() + 1);

export const FIELD =
  "min-h-12 rounded-(--radius-lg) border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground";

/** Why a save failed, as the form says it: the API's own reason for invalid input. */
export function saveFailure(error: unknown): string {
  if (error instanceof ApiError && (error.status === 400 || error.status === 422))
    return t("catalog.errors.invalid");
  return failureText(error);
}

export const isConflict = (error: unknown) =>
  error instanceof ApiError && (error.status === 409 || error.code === "version_conflict");

/** A page of this area: the system header on phones, a plain one on the desktops. */
export function Page(props: {
  testID: string;
  title: string;
  right?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <NavPage
      testID={props.testID}
      headerTitle={<PageTitle>{props.title}</PageTitle>}
      headerClass={PAGE_HEADER}
      headerRight={props.right}
      header={
        <View class="min-h-14 flex-row items-center justify-between gap-3 border-b border-border px-4 py-3">
          <Text class="flex-1 text-xl font-display font-semibold text-foreground line-clamp-1">
            {props.title}
          </Text>
          {props.right}
        </View>
      }
    >
      <View class="flex-1 bg-background">{props.children}</View>
    </NavPage>
  );
}

/** The "+" in a page's header. */
export function AddButton(props: { testID: string; label: string; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class="h-11 min-w-11 items-center justify-center rounded-full px-2 active:bg-muted"
    >
      <Text class="text-2xl font-light text-accent-text">+</Text>
    </Button>
  );
}

export function Field(props: { label: string; hint?: string; children?: JSX.Element }) {
  return (
    <View class="gap-1.5">
      <Text class="text-sm font-medium text-foreground">{props.label}</Text>
      {props.children}
      <If when={props.hint}>
        <Text class="text-xs text-muted-foreground">{props.hint}</Text>
      </If>
    </View>
  );
}

export function TextField(props: {
  testID: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  hint?: string;
  keyboardType?: "default" | "number-pad" | "decimal-pad" | "email-address";
  autoCapitalize?: "none" | "sentences" | "words";
  multiline?: boolean;
  maxLength?: number;
  /** The text is hidden (a password). */
  masked?: boolean;
}) {
  return (
    <Field label={props.label} hint={props.hint}>
      <Input
        testID={props.testID}
        accessibilityLabel={props.label}
        value={props.value}
        onChange={(event) => props.onChange(event.value)}
        placeholder={props.placeholder}
        keyboardType={props.keyboardType}
        autoCapitalize={props.autoCapitalize ?? "sentences"}
        autoCorrect={props.keyboardType === undefined || props.keyboardType === "default"}
        multiline={props.multiline}
        maxLength={props.maxLength}
        masked={props.masked}
        autoComplete={props.masked ? "new-password" : undefined}
        class={`${FIELD} ${props.multiline ? "min-h-24 py-3" : ""}`}
      />
    </Field>
  );
}

/** What went wrong, where the form's actions are. */
export function FormFailure(props: { text: string | null }) {
  return (
    <If when={props.text}>
      <View class="rounded-(--radius-lg) bg-danger-soft p-3" accessibilityLiveRegion="assertive">
        <Text class="text-sm text-danger-fg">{props.text}</Text>
      </View>
    </If>
  );
}

/** A note that something went well, or needs a look. */
export function Notice(props: { text: string; tone?: "success" | "warning"; testID?: string }) {
  return (
    <View
      testID={props.testID}
      class={`rounded-(--radius-lg) p-3 ${props.tone === "warning" ? "bg-warning-soft" : "bg-success-soft"}`}
      accessibilityLiveRegion="polite"
    >
      <Text class={`text-sm ${props.tone === "warning" ? "text-warning-fg" : "text-success-fg"}`}>
        {props.text}
      </Text>
    </View>
  );
}

/** A choice that is on or off among others, as a pill. */
export function Chip(props: {
  label: string;
  selected: boolean;
  onPress: () => void;
  testID?: string;
  disabled?: boolean;
}) {
  return (
    <Button
      testID={props.testID}
      role="checkbox"
      selected={props.selected}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`min-h-11 flex-row items-center rounded-full border px-4 disabled:opacity-50 ${
        props.selected ? "border-primary bg-primary" : "border-input bg-card active:bg-muted"
      }`}
    >
      <Text
        class={`text-sm font-medium ${props.selected ? "text-primary-foreground" : "text-foreground"}`}
      >
        {props.label}
      </Text>
    </Button>
  );
}

/** A minus and plus around a whole number. */
export function Stepper(props: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  label: string;
  testID?: string;
}) {
  const step = (by: number) =>
    props.onChange(Math.min(props.max, Math.max(props.min, props.value + by)));
  return (
    <View class="flex-row items-center gap-3" accessibilityLabel={props.label}>
      <Button
        testID={props.testID ? `${props.testID}-less` : undefined}
        accessibilityLabel={t("catalog.less")}
        disabled={props.value <= props.min}
        onPress={() => step(-1)}
        class="h-12 w-12 items-center justify-center rounded-full border border-input bg-card active:bg-muted disabled:opacity-40"
      >
        <Text class="text-xl text-foreground">−</Text>
      </Button>
      <Text
        testID={props.testID ? `${props.testID}-value` : undefined}
        class="min-w-10 text-center text-xl font-semibold text-foreground"
      >
        {String(props.value)}
      </Text>
      <Button
        testID={props.testID ? `${props.testID}-more` : undefined}
        accessibilityLabel={t("catalog.moreOne")}
        disabled={props.value >= props.max}
        onPress={() => step(1)}
        class="h-12 w-12 items-center justify-center rounded-full border border-input bg-card active:bg-muted disabled:opacity-40"
      >
        <Text class="text-xl text-foreground">+</Text>
      </Button>
    </View>
  );
}

/** A bottom sheet of a form, with its grabber and title. */
export function FormSheet(props: {
  open: boolean;
  title: string;
  onClose: () => void;
  children?: JSX.Element;
}) {
  return (
    <Sheet
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      closeOnSwipe
      accessibilityLabel={props.title}
      popupClass="max-h-[92%] rounded-t-(--radius-xl) bg-card"
      backdropClass="bg-black/40"
    >
      <Scroll contentClass="gap-4 p-5 pb-8" keyboardShouldPersistTaps="handled">
        <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
        <Text class="text-xl font-display font-semibold text-foreground">{props.title}</Text>
        {props.children}
      </Scroll>
    </Sheet>
  );
}

const HOURS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"));
const MINUTES = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, "0"));

/**
 * A wall-clock time (`HH:MM`): a press opens a sheet with the hours and the minutes, two taps
 * away, every five minutes.
 */
export function TimeChoice(props: {
  testID: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  invalid?: boolean;
  disabled?: boolean;
}) {
  const open = signal(false);
  const hour = () => props.value.slice(0, 2);
  const minute = () => props.value.slice(3, 5);
  const pick = (h: string, m: string) => props.onChange(`${h}:${m}`);
  return (
    <View>
      <Button
        testID={props.testID}
        accessibilityLabel={`${props.label}: ${props.value}`}
        disabled={props.disabled}
        onPress={() => open.set(true)}
        class={`min-h-12 min-w-20 items-center justify-center rounded-(--radius-lg) border px-3 active:bg-muted disabled:opacity-50 ${
          props.invalid ? "border-danger-fg bg-danger-soft" : "border-input bg-background"
        }`}
      >
        <Text
          class={`text-base font-semibold ${props.invalid ? "text-danger-fg" : "text-foreground"}`}
        >
          {props.value}
        </Text>
      </Button>
      <Sheet
        open={open()}
        onOpenChange={(event) => {
          if (!event.open) open.set(false);
        }}
        closeOnSwipe
        accessibilityLabel={props.label}
        popupClass="rounded-t-(--radius-xl) bg-card"
        backdropClass="bg-black/40"
      >
        <View class="gap-4 p-5 pb-8">
          <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
          <View class="flex-row items-center justify-between">
            <Text class="text-lg font-semibold text-foreground">{props.label}</Text>
            <Text class="text-2xl font-semibold text-accent-text">{props.value}</Text>
          </View>
          <Text class="text-xs font-semibold text-muted-foreground">{t("catalog.time.hour")}</Text>
          <View class="flex-row flex-wrap gap-2">
            <Each of={HOURS}>
              {(h) => (
                <Button
                  testID={`${props.testID}-h${h()}`}
                  role="radio"
                  selected={hour() === h()}
                  onPress={() => pick(h(), minute())}
                  class={`h-11 w-12 items-center justify-center rounded-(--radius-md) ${
                    hour() === h() ? "bg-primary" : "bg-muted active:opacity-80"
                  }`}
                >
                  <Text
                    class={`text-base ${hour() === h() ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                  >
                    {h()}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
          <Text class="text-xs font-semibold text-muted-foreground">
            {t("catalog.time.minute")}
          </Text>
          <View class="flex-row flex-wrap gap-2">
            <Each of={MINUTES}>
              {(m) => (
                <Button
                  testID={`${props.testID}-m${m()}`}
                  role="radio"
                  selected={minute() === m()}
                  onPress={() => pick(hour(), m())}
                  class={`h-11 w-12 items-center justify-center rounded-(--radius-md) ${
                    minute() === m() ? "bg-primary" : "bg-muted active:opacity-80"
                  }`}
                >
                  <Text
                    class={`text-base ${minute() === m() ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                  >
                    {m()}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
          <ActionButton
            testID={`${props.testID}-done`}
            label={t("catalog.done")}
            onPress={() => open.set(false)}
          />
        </View>
      </Sheet>
    </View>
  );
}

/** "lun, 14 dic": a calendar date of the salon, short. */
export function formatShortDay(date: string, locale: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/** A calendar date (`YYYY-MM-DD`) from a calendar in a popup (desktops) or a sheet (phones). */
export function DateChoice(props: {
  testID: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** The earliest date that can be picked. */
  min?: string;
}) {
  return (
    <DatePicker
      value={props.value}
      onChange={(event) => {
        if (typeof event.value === "string") props.onChange(event.value.slice(0, 10));
      }}
      firstDayOfWeek={1}
      disabledMatcher={props.min ? { before: props.min } : null}
      accessibilityLabel={props.label}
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
          testID={props.testID}
          class="min-h-12 flex-row items-center justify-between rounded-(--radius-lg) border border-input bg-background px-3"
        >
          <Text class="text-base text-foreground">
            {sentenceCase(formatShortDay(props.value, displayLocale()))}
          </Text>
          <Text class="text-xl text-muted-foreground">▾</Text>
        </View>
      }
    />
  );
}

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

/** Asks before a change that is hard to take back; true when the person goes ahead. */
export async function confirm(options: {
  title: string;
  description: string;
  action: string;
  destructive?: boolean;
}): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: options.title,
    description: options.description,
    actions: [
      { id: "back", label: t("common.cancel"), role: "cancel" },
      { id: "go", label: options.action, role: options.destructive ? "destructive" : "default" },
    ],
  });
  return action === "go";
}

/**
 * Cents from a price as typed: "25", "25,5", "25,50", "1.234,50" or "25.50". Null when it is not
 * a price.
 */
export function parsePrice(input: string): number | null {
  const text = input.trim().replace(/\s|€/g, "");
  if (!/^\d[\d.,]*$/.test(text)) return null;
  const lastDot = text.lastIndexOf(".");
  const lastComma = text.lastIndexOf(",");
  const decimalAt = Math.max(lastDot, lastComma);
  let whole = text;
  let fraction = "";
  if (decimalAt !== -1) {
    const after = text.slice(decimalAt + 1);
    const mixed = lastDot !== -1 && lastComma !== -1;
    // "1.234" is a thousands group unless it is the only mark and has 1-2 digits after it.
    const isDecimal = mixed || after.length <= 2;
    if (isDecimal) {
      if (after.length > 2) return null;
      const before = text.slice(0, decimalAt);
      if (!/^\d{1,3}([.,]\d{3})*$|^\d+$/.test(before)) return null;
      whole = before.replace(/[.,]/g, "");
      fraction = after;
    } else {
      if (!/^\d{1,3}([.,]\d{3})+$/.test(text)) return null;
      whole = text.replace(/[.,]/g, "");
    }
  }
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0") || 0);
  return Number.isSafeInteger(cents) ? cents : null;
}

/** A price in cents as the field shows it: "25" or "25,50" (a comma in Spanish). */
export function centsToInput(cents: number, locale = displayLocale()): string {
  const text = cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
  return /^es\b/i.test(locale) ? text.replace(".", ",") : text;
}

/** A whole number of minutes as typed, or null. */
export function parseMinutes(input: string, max = 24 * 60): number | null {
  const text = input.trim();
  if (!/^\d{1,4}$/.test(text)) return null;
  const minutes = Number(text);
  return minutes <= max ? minutes : null;
}

export { formatDuration } from "../../ui/duration";

/** The offset of `timeZone` from UTC at `instant`, in minutes. */
function offsetMinutes(instant: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return Math.round((asUtc - instant.getTime()) / 60_000);
}

/** The instant of the salon's wall-clock `time` (`HH:MM`) on its day `date`, as an ISO string. */
export function zonedInstant(date: string, time: string, zone: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const [hour, minute] = time.split(":").map(Number) as [number, number];
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  // Twice: the offset at the time may differ from the one at the UTC guess (a DST change).
  const first = guess - offsetMinutes(new Date(guess), zone) * 60_000;
  return new Date(guess - offsetMinutes(new Date(first), zone) * 60_000).toISOString();
}

/** The salon's wall-clock time (`HH:MM`) at `instant`. */
export function timeIn(instant: string, zone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(instant));
}

/** Weekdays Monday first, as the API numbers them (0 = Sunday … 6 = Saturday). */
export const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;

/** "Lunes": a weekday (0 = Sunday … 6 = Saturday) in full. */
export function weekdayName(weekday: number, locale = displayLocale()): string {
  // 2026-12-06 is a Sunday, the weekday 0.
  const [year, month, day] = addDays("2026-12-06", weekday).split("-").map(Number) as [
    number,
    number,
    number,
  ];
  return sentenceCase(
    new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday: "long" }).format(
      new Date(Date.UTC(year, month - 1, day)),
    ),
  );
}

/** A day's working ranges, in order. */
export interface TimeRange {
  start: string;
  end: string;
}

export type RangeIssue = "order" | "overlap";

/** What is wrong with each range of a day (none when it can be saved). */
export function rangeIssues(ranges: readonly TimeRange[]): (RangeIssue | null)[] {
  const issues: (RangeIssue | null)[] = ranges.map((r) => (r.start >= r.end ? "order" : null));
  const sorted = ranges
    .map((range, index) => ({ ...range, index }))
    .sort((a, b) => a.start.localeCompare(b.start));
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1];
    const current = sorted[i];
    if (previous && current && current.start < previous.end && !issues[current.index])
      issues[current.index] = "overlap";
  }
  return issues;
}

/** The next range a day gets: the morning, or an hour after the last one ends. */
export function nextRange(ranges: readonly TimeRange[]): TimeRange {
  const last = ranges[ranges.length - 1];
  if (!last) return { start: "09:00", end: "14:00" };
  const hour = Math.min(Number(last.end.slice(0, 2)) + 1, 22);
  const start = `${String(hour).padStart(2, "0")}:${last.end.slice(3)}`;
  return { start, end: start < "20:00" ? "20:00" : "23:00" };
}

/**
 * The ranges of a day, each a start and an end with a way to take it out, and one more range for
 * a split shift. `testID` prefixes each part's id.
 */
export function RangesEditor(props: {
  testID: string;
  ranges: readonly TimeRange[];
  onChange: (ranges: TimeRange[]) => void;
  readonly?: boolean;
}) {
  const issues = () => rangeIssues(props.ranges);
  const set = (index: number, range: TimeRange) =>
    props.onChange(props.ranges.map((r, i) => (i === index ? range : r)));
  return (
    <View class="gap-2">
      <Each of={props.ranges} key="index">
        {(range, index) => (
          <View class="gap-1">
            <View class="flex-row items-center gap-2">
              <TimeChoice
                testID={`${props.testID}-${index()}-start`}
                label={t("catalog.hours.from")}
                value={range().start}
                invalid={issues()[index()] !== null}
                disabled={props.readonly}
                onChange={(start) => set(index(), { ...range(), start })}
              />
              <Text class="text-base text-muted-foreground">–</Text>
              <TimeChoice
                testID={`${props.testID}-${index()}-end`}
                label={t("catalog.hours.to")}
                value={range().end}
                invalid={issues()[index()] !== null}
                disabled={props.readonly}
                onChange={(end) => set(index(), { ...range(), end })}
              />
              <View class="flex-1" />
              <If when={!props.readonly}>
                <Button
                  testID={`${props.testID}-${index()}-remove`}
                  accessibilityLabel={t("catalog.hours.removeRange")}
                  onPress={() => props.onChange(props.ranges.filter((_, i) => i !== index()))}
                  class="h-12 w-12 items-center justify-center rounded-full active:bg-muted"
                >
                  <Text class="text-lg text-muted-foreground">✕</Text>
                </Button>
              </If>
            </View>
            <If when={issues()[index()]}>
              <Text class="text-xs text-danger-fg">
                {issues()[index()] === "order"
                  ? t("catalog.hours.orderIssue")
                  : t("catalog.hours.overlapIssue")}
              </Text>
            </If>
          </View>
        )}
      </Each>
      <If when={!props.readonly && props.ranges.length < 8}>
        <Button
          testID={`${props.testID}-add`}
          onPress={() => props.onChange([...props.ranges, nextRange(props.ranges)])}
          class="min-h-11 flex-row items-center self-start rounded-(--radius-lg) px-2 active:bg-muted"
        >
          <Text class="text-sm font-semibold text-accent-text">
            {props.ranges.length ? t("catalog.hours.addRange") : t("catalog.hours.addFirstRange")}
          </Text>
        </Button>
      </If>
    </View>
  );
}

/** "10:00–14:00 · 16:00–20:00", or the day off. */
export function rangesText(ranges: readonly { startTime: string; endTime: string }[]): string {
  return ranges.length
    ? ranges.map((r) => `${r.startTime}–${r.endTime}`).join(" · ")
    : t("catalog.hours.dayOff");
}

/**
 * Appointments a schedule change leaves outside it: they stay booked, the team moves or cancels
 * them from the agenda.
 */
export function ConflictsNotice(props: {
  conflicts: readonly ScheduleConflict[];
  testID?: string;
}) {
  return (
    <If when={props.conflicts.length > 0}>
      <View
        testID={props.testID}
        class="gap-1 rounded-(--radius-lg) bg-warning-soft p-3"
        accessibilityLiveRegion="polite"
      >
        <Text class="text-sm font-semibold text-warning-fg">
          {props.conflicts.length === 1
            ? t("catalog.conflicts.titleOne")
            : t("catalog.conflicts.titleOther", { count: props.conflicts.length })}
        </Text>
        <Each of={props.conflicts.slice(0, 5)}>
          {(conflict) => (
            <Text class="text-sm text-warning-fg">
              {`· ${formatDateTime(conflict().startsAt, displayLocale(), timeZone())}`}
            </Text>
          )}
        </Each>
        <Text class="text-xs text-warning-fg">{t("catalog.conflicts.hint")}</Text>
      </View>
    </If>
  );
}

/** A fresh key for a create that a retry must not repeat. */
export const newKey = () => crypto.randomUUID();
