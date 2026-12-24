/**
 * What the sales pages share: money typed the Spanish way, days of the salon typed as
 * `dd/mm/aaaa`, the idempotency keys of a sale, a client picker, form fields and messages.
 */
import type { AdminClient } from "@sob/contracts";
import type { JSX } from "nsh";
import { effect, resource, Scroll, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { addDays, dateIn, formatMoney, startOfDay } from "../../format";
import { ActionButton, Avatar, ErrorState, Loading } from "../../ui/kit";
import { Chip } from "../booking/parts";

export const SEARCH_DELAY_MS = 300;

/** "25,00 €" for cents of euros, in the app's language. */
export const euros = (cents: number) => formatMoney(cents, "EUR", displayLocale());

/**
 * Cents from what was typed: "25", "25,5", "25,50", "1.250,00", "25.50" and "25 €" all read as
 * euros; null when it is not an amount (letters, three decimals, a negative).
 */
export function parseCents(typed: string): number | null {
  let text = typed.replace(/[\s€]/g, "");
  if (!text) return null;
  const comma = text.lastIndexOf(",");
  const dot = text.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) {
    // Both: the later one is the decimal mark, the other groups thousands.
    const decimal = comma > dot ? "," : ".";
    const group = decimal === "," ? "." : ",";
    text = text.split(group).join("").replace(decimal, ".");
  } else if (comma >= 0) {
    text = text.replace(",", ".");
  } else if (dot >= 0 && /^\d{1,3}(\.\d{3})+$/.test(text)) {
    // "1.250" is a thousand two hundred and fifty euros in Spain.
    text = text.split(".").join("");
  }
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".") as [string, string?];
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

/** The cents as an input shows them: "25,50". */
export const centsText = (cents: number) =>
  `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, "0")}`;

/** `YYYY-MM-DD` from "31/12/2027" (or "31-12-2027", "31.12.27"); null when it is no date. */
export function parseDay(typed: string): string | null {
  const match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(typed.trim());
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = match[3]?.length === 2 ? 2000 + Number(match[3]) : Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1) return null;
  return date.toISOString().slice(0, 10);
}

/** "31/12/2027" for the salon's day `2027-12-31`. */
export function dayText(date: string): string {
  const [year, month, day] = date.split("-") as [string, string, string];
  return `${day}/${month}/${year}`;
}

/** The instant the salon's day `date` ends: what the API takes as "valid through". */
export const endOfDay = (date: string) => startOfDay(addDays(date, 1), timeZone()).toISOString();

/** The salon's last valid day of an expiry instant (the instant is the end of that day). */
export const lastDay = (expiresAt: string) =>
  dateIn(new Date(Date.parse(expiresAt) - 1), timeZone());

/** "31 dic 2027": a day of the salon, from an instant. */
export function shortDate(instant: string): string {
  return new Intl.DateTimeFormat(displayLocale(), {
    timeZone: timeZone(),
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(instant));
}

/** "31 dic 2027, 10:30". */
export function dateTime(instant: string): string {
  return new Intl.DateTimeFormat(displayLocale(), {
    timeZone: timeZone(),
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(instant));
}

/** A key the API recognises a repeated request by: a lost answer retried does not sell twice. */
export const newKey = () => crypto.randomUUID();

/** Asks before something that moves money or cannot be undone. */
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

export const FIELD =
  "min-h-12 rounded-(--radius-lg) border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground";

/** A labelled text field of a form. */
export function Field(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  testID?: string;
  placeholder?: string;
  hint?: string;
  keyboardType?:
    "default" | "decimal-pad" | "number-pad" | "numbers-and-punctuation" | "email-address";
  maxLength?: number;
  multiline?: boolean;
  disabled?: boolean;
  autoCapitalize?: "none" | "sentences" | "words" | "characters";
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
        keyboardType={props.keyboardType}
        autoCapitalize={props.autoCapitalize ?? "sentences"}
        autoCorrect={false}
        maxLength={props.maxLength}
        multiline={props.multiline}
        readonly={props.disabled}
        class={`${FIELD} ${props.multiline ? "min-h-20 py-3" : ""} ${props.disabled ? "opacity-60" : ""}`}
      />
      <If when={props.hint}>
        <Text class="text-xs text-muted-foreground">{props.hint}</Text>
      </If>
    </View>
  );
}

/** A message in a form or a page: what went wrong, or what to know. */
export function Message(props: { text: string; tone?: "danger" | "warning" | "success" | "info" }) {
  const tone = () => {
    switch (props.tone ?? "danger") {
      case "danger":
        return ["bg-danger-soft", "text-danger-fg"];
      case "warning":
        return ["bg-warning-soft", "text-warning-fg"];
      case "success":
        return ["bg-success-soft", "text-success-fg"];
      default:
        return ["bg-muted", "text-foreground"];
    }
  };
  return (
    <View
      class={`rounded-(--radius-lg) p-3 ${tone()[0]}`}
      accessibilityLiveRegion={props.tone === "danger" ? "assertive" : "polite"}
    >
      <Text class={`text-sm ${tone()[1]}`}>{props.text}</Text>
    </View>
  );
}

/** A small key figure: a label above a big number. */
export function Figure(props: { label: string; value: string; testID?: string }) {
  return (
    <View class="min-w-32 flex-1 gap-1 rounded-(--radius-lg) border border-border bg-card p-3">
      <Text class="text-xs font-semibold text-muted-foreground">{props.label}</Text>
      <Text testID={props.testID} class="text-xl font-display font-semibold text-foreground">
        {props.value}
      </Text>
    </View>
  );
}

/** A bottom sheet of a form, scrolling, with a grab handle and a title. */
export function FormSheet(props: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: JSX.Element;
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

/**
 * Who the sale is for: search the directory by name, phone or email and pick one. `optional`
 * offers "no client" (a walk-in buyer) too.
 */
export function ClientPicker(props: {
  value: { id: string; name: string } | null;
  onChange: (client: { id: string; name: string } | null) => void;
  label: string;
  optional?: boolean;
  disabled?: boolean;
  testID?: string;
}) {
  const typed = signal("");
  const search = signal("");
  effect(() => {
    const next = typed().trim();
    const timer = setTimeout(() => search.set(next), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });
  const found = resource(
    () => (search() && !props.value ? search() : null),
    (query, { signal: abort }) =>
      requireApi().admin.clients.list(
        { search: query, page: 1, pageSize: 8, sort: "name", order: "asc" },
        abort,
      ),
  );
  const prefix = props.testID ?? "client-picker";

  return (
    <View class="gap-1.5">
      <Text class="text-sm font-medium text-foreground">{props.label}</Text>
      <If
        when={props.value}
        else={
          <View class="gap-2">
            <Input
              testID={`${prefix}-search`}
              accessibilityLabel={props.label}
              value={typed()}
              onChange={(event) => typed.set(event.value)}
              placeholder={t("sales.client.search")}
              autoCapitalize="none"
              autoCorrect={false}
              readonly={props.disabled}
              class={FIELD}
            />
            <If when={search()}>
              <If
                when={!found.error()}
                else={<ErrorState error={found.error()} onRetry={found.refetch} />}
              >
                <If when={found()} else={<Loading />}>
                  {(result) => (
                    <View class="overflow-hidden rounded-(--radius-lg) border border-border">
                      <If
                        when={result().clients.length > 0}
                        else={
                          <Text class="p-3 text-sm text-muted-foreground">
                            {t("sales.client.none", { query: search() })}
                          </Text>
                        }
                      >
                        <Each of={result().clients}>
                          {(client) => (
                            <ClientOption
                              client={client()}
                              testID={`${prefix}-${client().id}`}
                              onPress={() => {
                                props.onChange({ id: client().id, name: client().name });
                                typed.set("");
                              }}
                            />
                          )}
                        </Each>
                      </If>
                    </View>
                  )}
                </If>
              </If>
            </If>
            <If when={props.optional}>
              <Text class="text-xs text-muted-foreground">{t("sales.client.optional")}</Text>
            </If>
          </View>
        }
      >
        {(client) => (
          <View class="min-h-12 flex-row items-center gap-3 rounded-(--radius-lg) border border-input bg-background px-3">
            <Avatar name={client().name} size={32} />
            <Text class="flex-1 text-base text-foreground">{client().name}</Text>
            <Button
              testID={`${prefix}-change`}
              disabled={props.disabled}
              onPress={() => props.onChange(null)}
              class="min-h-11 justify-center px-2 active:bg-muted disabled:opacity-50"
            >
              <Text class="text-sm font-semibold text-accent-text">{t("sales.client.change")}</Text>
            </Button>
          </View>
        )}
      </If>
    </View>
  );
}

function ClientOption(props: { client: AdminClient; onPress: () => void; testID: string }) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      class="min-h-12 flex-row items-center gap-3 border-b border-border px-3 py-2 active:bg-muted"
    >
      <Avatar name={props.client.name} size={32} />
      <View class="flex-1">
        <Text class="text-base text-foreground line-clamp-1">{props.client.name}</Text>
        <If when={props.client.phone ?? props.client.email}>
          <Text class="text-sm text-muted-foreground line-clamp-1">
            {props.client.phone ?? props.client.email ?? ""}
          </Text>
        </If>
      </View>
    </Button>
  );
}

/** A primary and a ghost button at the foot of a form. */
export function FormActions(props: {
  label: string;
  busy: boolean;
  onSave: () => void;
  onCancel: () => void;
  testID?: string;
  disabled?: boolean;
}) {
  return (
    <View class="gap-3 pt-1">
      <ActionButton
        testID={props.testID}
        label={props.label}
        busy={props.busy}
        disabled={props.disabled}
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

/** A sideways row of chips, one chosen: a filter, a preset. */
export function ChoiceStrip<T extends string>(props: {
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  testID?: string;
  disabled?: boolean;
}) {
  return (
    <Scroll horizontal scrollbar={false} contentClass="flex-row gap-2 py-1">
      <Each of={props.options}>
        {(option) => (
          <Chip
            testID={props.testID ? `${props.testID}-${option().value}` : undefined}
            selected={props.value === option().value}
            disabled={props.disabled}
            onPress={() => props.onChange(option().value)}
          >
            <Text
              class={`text-sm font-semibold ${props.value === option().value ? "text-primary-foreground" : "text-foreground"}`}
            >
              {option().label}
            </Text>
          </Chip>
        )}
      </Each>
    </Scroll>
  );
}

/** `date` moved by `months` calendar months, the day kept within the month (31 jan + 1 → 28 feb). */
export function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target.toISOString().slice(0, 10);
}

type ExpiryPreset = "none" | "6m" | "1y" | "2y" | "date";

/** What an expiry chooser holds: the last valid day, none, or a typed day that is no date. */
export type Expiry = { kind: "none" } | { kind: "day"; date: string } | { kind: "invalid" };

/**
 * Until when something is valid: no end, six months, a year, two years from today, or a day
 * typed as dd/mm/aaaa. Starts at `initial` (a typed day) or no end.
 */
export function ExpiryChooser(props: {
  initial: string | null;
  onChange: (expiry: Expiry) => void;
  disabled?: boolean;
  testID?: string;
}) {
  const preset = signal<ExpiryPreset>(props.initial ? "date" : "none");
  const typed = signal(props.initial ? dayText(props.initial) : "");
  const today = () => dateIn(new Date(), timeZone());
  effect(() => {
    const chosen = preset();
    const text = typed();
    if (chosen === "none") return props.onChange({ kind: "none" });
    if (chosen !== "date") {
      const months = chosen === "6m" ? 6 : chosen === "1y" ? 12 : 24;
      return props.onChange({ kind: "day", date: addMonths(today(), months) });
    }
    const date = parseDay(text);
    props.onChange(date && date >= today() ? { kind: "day", date } : { kind: "invalid" });
  });
  return (
    <View class="gap-2">
      <ChoiceStrip<ExpiryPreset>
        testID={props.testID}
        disabled={props.disabled}
        options={[
          { value: "none", label: t("sales.expiry.none") },
          { value: "6m", label: t("sales.expiry.sixMonths") },
          { value: "1y", label: t("sales.expiry.oneYear") },
          { value: "2y", label: t("sales.expiry.twoYears") },
          { value: "date", label: t("sales.expiry.date") },
        ]}
        value={preset()}
        onChange={preset.set}
      />
      <If when={preset() === "date"}>
        <Field
          testID={props.testID ? `${props.testID}-day` : undefined}
          label={t("sales.expiry.until")}
          value={typed()}
          onChange={typed.set}
          placeholder={t("sales.expiry.placeholder")}
          keyboardType="numbers-and-punctuation"
          maxLength={10}
          disabled={props.disabled}
        />
      </If>
    </View>
  );
}
