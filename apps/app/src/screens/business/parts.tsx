/**
 * Pieces the business pages share: their page frame, the period picker, figures with their change,
 * bar charts drawn from views, notices, fields and the confirmations before an action.
 */
import type { JSX } from "nsh";
import { Scroll, signal, Text, View } from "nsh";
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
import { Haptics } from "nsh/mobile";
import { displayLocale } from "../../data/preferences";
import { addDays, formatWeekdayInitial, sentenceCase } from "../../format";
import { ActionButton, PAGE_HEADER, PageTitle, Segmented } from "../../ui/kit";
import { change, type Period, type PeriodKind, presetRange } from "./period";

/** A business page: the system header on phones, a title bar on the desktops. */
export function Page(props: {
  testID: string;
  title: string;
  headerRight?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <NavPage
      testID={props.testID}
      headerTitle={<PageTitle>{props.title}</PageTitle>}
      headerClass={PAGE_HEADER}
      headerRight={props.headerRight}
      header={
        <View class="flex-row items-center justify-between border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">{props.title}</Text>
          {props.headerRight}
        </View>
      }
    >
      <View class="flex-1 bg-background">{props.children}</View>
    </NavPage>
  );
}

/** A header button: "+", "Editar"… */
export function HeaderButton(props: {
  label: string;
  onPress: () => void;
  testID?: string;
  accessibilityLabel?: string;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      class="h-11 min-w-11 items-center justify-center rounded-full px-2 active:bg-muted"
    >
      <Text
        class={
          props.label === "+"
            ? "text-2xl font-light text-accent-text"
            : "text-base font-semibold text-accent-text"
        }
      >
        {props.label}
      </Text>
    </Button>
  );
}

/** The salon's period a report covers: today, this week, this month, or dates chosen. */
export function PeriodPicker(props: {
  period: Period;
  today: string;
  onChange: (period: Period) => void;
}) {
  function pick(kind: PeriodKind) {
    if (kind === "custom") {
      props.onChange({ ...props.period, kind: "custom" });
      return;
    }
    props.onChange({ kind, ...presetRange(kind, props.today) });
  }
  return (
    <View class="gap-2">
      <Segmented<PeriodKind>
        options={[
          { value: "today", label: t("business.period.today") },
          { value: "week", label: t("business.period.week") },
          { value: "month", label: t("business.period.month") },
          { value: "custom", label: t("business.period.custom") },
        ]}
        value={props.period.kind}
        onChange={pick}
      />
      <If when={props.period.kind === "custom"}>
        <DatePicker
          range
          value={[props.period.from, props.period.to]}
          onChange={(event) => {
            const value = event.value;
            if (!Array.isArray(value)) return;
            const [from, to] = value;
            if (from && to)
              props.onChange({ kind: "custom", from: from.slice(0, 10), to: to.slice(0, 10) });
          }}
          firstDayOfWeek={1}
          accessibilityLabel={t("business.period.pick")}
          previousAccessibilityLabel={t("business.period.previousMonth")}
          nextAccessibilityLabel={t("business.period.nextMonth")}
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
              testID="period-dates"
              class="min-h-12 flex-row items-center justify-center rounded-(--radius-lg) border border-input bg-card px-3"
            >
              <Text class="text-base font-semibold text-foreground">
                {formatRange(props.period, displayLocale())}
              </Text>
            </View>
          }
        />
      </If>
    </View>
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

/** "9 dic" for the calendar date `2026-12-09`. */
/** "dic 26" for a "2026-12" month. */
export function shortMonth(month: string, locale: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    month: "short",
    year: "2-digit",
  }).format(new Date(Date.UTC(year, number - 1, 1)));
}

export function shortDay(date: string, locale: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/** "1 dic – 31 dic" or "9 dic". */
export function formatRange(range: { from: string; to: string }, locale: string): string {
  return range.from === range.to
    ? shortDay(range.from, locale)
    : `${shortDay(range.from, locale)} – ${shortDay(range.to, locale)}`;
}

export function formatPercent(rate: number | null | undefined, locale: string): string {
  if (rate === null || rate === undefined) return "–";
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(rate);
}

export function formatCount(value: number, locale: string): string {
  return new Intl.NumberFormat(locale).format(value);
}

/** A figure of a report, with how it moved against the period before. */
export function Kpi(props: {
  label: string;
  value: string;
  /** The current and previous raw values; nothing shows without a previous one. */
  now?: number | null;
  before?: number | null;
  /** Lower is better (no-shows). */
  inverse?: boolean;
  hint?: string;
  testID?: string;
}) {
  const delta = () => change(props.now, props.before);
  const tone = () => {
    const d = delta();
    if (d === null || d === 0) return "text-muted-foreground";
    return d > 0 !== Boolean(props.inverse) ? "text-success-fg" : "text-danger-fg";
  };
  const deltaText = () => {
    const d = delta();
    if (d === null) return props.before === undefined ? "" : t("business.kpi.noComparison");
    if (d === 0) return t("business.kpi.same");
    const arrow = d > 0 ? "▲" : "▼";
    return `${arrow} ${formatPercent(Math.abs(d), displayLocale())}`;
  };
  return (
    <View
      testID={props.testID}
      class="min-h-24 flex-1 gap-1 rounded-(--radius-xl) border border-border bg-card p-3"
      style={{ minWidth: 150 }}
      accessible
      accessibilityLabel={`${props.label}: ${props.value}. ${deltaText()}`}
    >
      <Text class="text-xs font-medium text-muted-foreground">{props.label}</Text>
      <Text class="text-2xl font-semibold text-foreground">{props.value}</Text>
      <If when={deltaText()}>
        <Text class={`text-xs font-semibold ${tone()}`}>{deltaText()}</Text>
      </If>
      <If when={props.hint}>
        <Text class="text-xs text-muted-foreground">{props.hint}</Text>
      </If>
    </View>
  );
}

/** Figures two to a row on a phone, more on wider screens. */
export function KpiGrid(props: { children?: JSX.Element }) {
  return <View class="flex-row flex-wrap gap-3">{props.children}</View>;
}

const CHART_HEIGHT = 120;

/** A column chart: one bar per value, the tallest filling the chart. */
export function Bars(props: {
  values: readonly { key: string; value: number }[];
  /** What the first and last bars stand for, under the chart. */
  startLabel?: string;
  endLabel?: string;
  accessibilityLabel: string;
  testID?: string;
}) {
  const max = () => Math.max(1, ...props.values.map((v) => v.value));
  return (
    <View
      testID={props.testID}
      class="gap-1"
      accessible
      accessibilityLabel={props.accessibilityLabel}
    >
      <View class="flex-row items-end gap-0.5" style={{ height: CHART_HEIGHT }}>
        <Each of={props.values}>
          {(bar) => (
            <View class="flex-1 justify-end" style={{ height: CHART_HEIGHT }}>
              <View
                class={`rounded-t-sm ${bar().value > 0 ? "bg-primary" : "bg-muted"}`}
                style={{
                  height: Math.max(2, Math.round((bar().value / max()) * CHART_HEIGHT)),
                }}
              />
            </View>
          )}
        </Each>
      </View>
      <View class="flex-row justify-between">
        <Text class="text-xs text-muted-foreground">{props.startLabel ?? ""}</Text>
        <Text class="text-xs text-muted-foreground">{props.endLabel ?? ""}</Text>
      </View>
    </View>
  );
}

/** A ranked list as horizontal bars: a label, its figure and a bar its size. */
export function HBars(props: {
  rows: readonly { key: string; label: string; value: number; display: string; detail?: string }[];
  testID?: string;
}) {
  const max = () => Math.max(1, ...props.rows.map((r) => r.value));
  return (
    <View testID={props.testID} class="gap-3 p-4">
      <Each of={props.rows}>
        {(row) => (
          <View class="gap-1" accessible accessibilityLabel={`${row().label}: ${row().display}`}>
            <View class="flex-row items-baseline justify-between gap-2">
              <Text class="flex-1 text-sm text-foreground line-clamp-1">{row().label}</Text>
              <Text class="text-sm font-semibold text-foreground">{row().display}</Text>
            </View>
            <View class="h-2 rounded-full bg-muted">
              <View
                class="h-2 rounded-full bg-primary"
                style={{ width: `${Math.max(2, Math.round((row().value / max()) * 100))}%` }}
              />
            </View>
            <If when={row().detail}>
              <Text class="text-xs text-muted-foreground">{row().detail}</Text>
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}

/** A line of news on a page: what went wrong, or what to know. */
export function Notice(props: {
  text: string;
  tone?: "danger" | "info" | "success";
  testID?: string;
}) {
  const box = () =>
    props.tone === "info"
      ? "bg-muted"
      : props.tone === "success"
        ? "bg-success-soft"
        : "bg-danger-soft";
  const fg = () =>
    props.tone === "info"
      ? "text-muted-foreground"
      : props.tone === "success"
        ? "text-success-fg"
        : "text-danger-fg";
  return (
    <View
      testID={props.testID}
      class={`rounded-(--radius-lg) p-3 ${box()}`}
      accessibilityLiveRegion={props.tone === "info" ? "polite" : "assertive"}
    >
      <Text class={`text-sm ${fg()}`}>{props.text}</Text>
    </View>
  );
}

export const FIELD =
  "min-h-12 rounded-(--radius-lg) border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground";

/** A labelled text field. */
export function Field(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  testID?: string;
  placeholder?: string;
  hint?: string;
  multiline?: boolean;
  maxLength?: number;
  keyboardType?: "default" | "decimal-pad" | "number-pad" | "email-address";
  autoCapitalize?: "none" | "sentences" | "words";
}) {
  return (
    <View class="gap-1.5">
      <Text class="text-sm font-medium text-foreground">{props.label}</Text>
      <Input
        testID={props.testID}
        accessibilityLabel={props.label}
        value={props.value}
        onChange={(event) => props.onChange(event.value)}
        placeholder={props.placeholder}
        multiline={props.multiline}
        maxLength={props.maxLength}
        keyboardType={props.keyboardType}
        autoCapitalize={props.autoCapitalize}
        class={props.multiline ? `${FIELD} min-h-28 py-3` : FIELD}
      />
      <If when={props.hint}>
        <Text class="text-xs text-muted-foreground">{props.hint}</Text>
      </If>
    </View>
  );
}

/** A search box; the page debounces what it reads from it. */
export function SearchField(props: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  testID?: string;
}) {
  return (
    <Input
      testID={props.testID}
      accessibilityLabel={props.placeholder}
      value={props.value}
      onChange={(event) => props.onChange(event.value)}
      placeholder={props.placeholder}
      returnKeyType="search"
      autoCorrect={false}
      autoCapitalize="none"
      class="min-h-12 rounded-(--radius-lg) border border-input bg-card px-3 text-base text-foreground placeholder:text-muted-foreground"
    />
  );
}

/** Asks before an action; true when the person goes ahead. */
export async function confirm(options: {
  title: string;
  message: string;
  action: string;
  cancel?: string;
  destructive?: boolean;
}): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: options.title,
    description: options.message,
    actions: [
      { id: "back", label: options.cancel ?? t("common.cancel"), role: "cancel" },
      { id: "go", label: options.action, role: options.destructive ? "destructive" : "default" },
    ],
  });
  return action === "go";
}

/** A key that makes a retried request count once. */
export const idempotencyKey = () =>
  `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

/** A bottom sheet with a form: a title, its fields and the button that saves them. */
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
      popupClass="max-h-[90%] rounded-t-(--radius-xl) bg-card"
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

/**
 * The save and cancel buttons of a sheet, and the reason a save failed. `onSave` throws to keep the
 * sheet open; a `FormMessage` is shown as is, anything else as the request's failure.
 */
export function SheetActions(props: {
  saveLabel: string;
  busy: boolean;
  failure: string | null;
  onSave: () => void;
  onCancel: () => void;
  testID?: string;
  destructive?: boolean;
}) {
  return (
    <View class="gap-3 pt-1">
      <If when={props.failure}>
        <Notice text={props.failure ?? ""} />
      </If>
      <ActionButton
        testID={props.testID}
        label={props.saveLabel}
        tone={props.destructive ? "danger" : "primary"}
        busy={props.busy}
        onPress={props.onSave}
      />
      <ActionButton
        tone="ghost"
        label={t("common.cancel")}
        disabled={props.busy}
        onPress={props.onCancel}
      />
    </View>
  );
}

/** A reason the form gives for not saving, not a request's failure. */
export class FormMessage extends Error {}

/**
 * Runs a sheet's save: shows `busy` while it runs, the failure text when it throws, and haptics on
 * either outcome.
 */
export function useSave(describe: (error: unknown) => string) {
  const busy = signal(false);
  const failure = signal<string | null>(null);
  /** `save` returns false when it stopped without saving (a confirmation dismissed). */
  async function run(save: () => Promise<undefined | boolean>) {
    if (busy()) return;
    busy.set(true);
    failure.set(null);
    try {
      if ((await save()) !== false) Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      failure.set(error instanceof FormMessage ? error.message : describe(error));
    } finally {
      busy.set(false);
    }
  }
  return { busy, failure, run };
}
