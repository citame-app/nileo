/**
 * What the settings pages share: the page frame (with a guard for unsaved changes), labelled
 * fields, the bar that saves or discards a form, and how numbers typed in Spanish are read.
 */
import type { JSX, KeyboardType } from "nsh";
import { Scroll, Text, View } from "nsh";
import { AlertDialog, Button, Input, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { useNav } from "../../nav";
import { ActionButton, ErrorState, Loading, PAGE_HEADER, PageTitle, Screen } from "../../ui/kit";

/** A settings page: the system header on phones, a header with a back button on desktops. */
export function SettingsPage(props: {
  testID: string;
  title: string;
  /** Unsaved changes: leaving asks first. */
  dirty?: boolean;
  children?: JSX.Element;
}) {
  const nav = useNav();

  async function back() {
    if (props.dirty && !(await confirmDiscard())) return;
    nav.pop();
  }

  return (
    <NavPage
      testID={props.testID}
      headerTitle={<PageTitle>{props.title}</PageTitle>}
      headerClass={PAGE_HEADER}
      popOnBack={!props.dirty}
      onBackPress={() => {
        if (props.dirty) void back();
      }}
      header={
        <View class="flex-row items-center gap-2 border-b border-border px-2 py-2">
          <Button
            testID={`${props.testID}-back`}
            accessibilityLabel={t("settings.back")}
            onPress={() => void back()}
            class="min-h-12 min-w-12 items-center justify-center rounded-(--radius-lg) active:bg-muted"
          >
            <Text class="text-2xl text-accent-text">‹</Text>
          </Button>
          <Text class="text-xl font-display font-semibold text-foreground">{props.title}</Text>
        </View>
      }
    >
      <Screen>{props.children}</Screen>
    </NavPage>
  );
}

/** The scrolling body of a settings page. */
export function Body(props: {
  children?: JSX.Element;
  refreshing?: boolean;
  onRefresh?: () => void;
}) {
  return (
    <Scroll
      class="flex-1"
      contentClass="gap-4 p-4 pb-16"
      keyboardShouldPersistTaps="handled"
      refreshing={props.refreshing}
      onRefresh={props.onRefresh}
    >
      {props.children}
    </Scroll>
  );
}

/** What a page shows while its data loads or after it failed to. */
export function Loaded<T>(props: {
  value: T | undefined;
  error: unknown;
  onRetry: () => void;
  children: (value: () => T) => JSX.Element;
}) {
  return (
    <If
      when={props.value}
      else={
        <If when={props.error} else={<Loading />}>
          <ErrorState error={props.error} onRetry={props.onRetry} />
        </If>
      }
    >
      {(value) => props.children(value as () => T)}
    </If>
  );
}

export async function confirmDiscard(): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: t("settings.discardTitle"),
    description: t("settings.discardMessage"),
    actions: [
      { id: "stay", label: t("settings.keepEditing"), role: "cancel" },
      { id: "discard", label: t("settings.discard"), role: "destructive" },
    ],
  });
  return action === "discard";
}

/** Asks before a destructive action; true when the user goes ahead. */
export async function confirm(title: string, message: string, label: string): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title,
    description: message,
    actions: [
      { id: "back", label: t("common.cancel"), role: "cancel" },
      { id: "go", label, role: "destructive" },
    ],
  });
  return action === "go";
}

const FIELD =
  "min-h-12 rounded-(--radius-lg) border bg-background px-3 text-base text-foreground placeholder:text-muted-foreground disabled:opacity-60";

/** A labelled text field with an optional hint and error below it. */
export function Field(props: {
  testID: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  error?: string | null;
  placeholder?: string;
  keyboardType?: KeyboardType;
  autoCapitalize?: "none" | "sentences" | "words" | "characters";
  multiline?: boolean;
  masked?: boolean;
  readonly?: boolean;
  maxLength?: number;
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
        autoCapitalize={props.autoCapitalize}
        autoCorrect={props.keyboardType ? false : undefined}
        multiline={props.multiline}
        masked={props.masked}
        readonly={props.readonly}
        maxLength={props.maxLength}
        class={`${FIELD} ${props.error ? "border-danger-fg" : "border-input"} ${
          props.multiline ? "min-h-24 py-3" : ""
        } ${props.readonly ? "opacity-60" : ""}`}
      />
      <If when={props.error}>
        <Text class="text-sm text-danger-fg">{props.error}</Text>
      </If>
      <If when={props.hint && !props.error}>
        <Text class="text-xs text-muted-foreground">{props.hint}</Text>
      </If>
    </View>
  );
}

/** A line of text inside a card: what a value is, read only. */
export function Fact(props: { label: string; value: string; testID?: string }) {
  return (
    <View class="min-h-12 flex-row items-center justify-between gap-3 px-4 py-3">
      <Text class="text-base text-foreground">{props.label}</Text>
      <Text testID={props.testID} class="shrink text-right text-base text-muted-foreground">
        {props.value}
      </Text>
    </View>
  );
}

export type Message = { text: string; tone: "success" | "danger" | "warning" | "info" };

const MESSAGE: Record<Message["tone"], string> = {
  success: "bg-success-soft text-success-fg",
  danger: "bg-danger-soft text-danger-fg",
  warning: "bg-warning-soft text-warning-fg",
  info: "bg-muted text-muted-foreground",
};

export function Banner(props: { message: Message; testID?: string }) {
  const part = (index: 0 | 1) => MESSAGE[props.message.tone].split(" ")[index];
  return (
    <View
      testID={props.testID}
      class={`rounded-(--radius-lg) p-3 ${part(0)}`}
      accessibilityLiveRegion={props.message.tone === "danger" ? "assertive" : "polite"}
    >
      <Text class={`text-sm ${part(1)}`}>{props.message.text}</Text>
    </View>
  );
}

/** A note that a part of the settings is edited on the web. */
export function WebOnly(props: { text?: string }) {
  return (
    <Text class="px-1 text-sm text-muted-foreground">{props.text ?? t("settings.onWeb")}</Text>
  );
}

/** Save and discard for a form, with what became of the last save. */
export function SaveBar(props: {
  testID: string;
  dirty: boolean;
  busy: boolean;
  message?: Message | null;
  onSave: () => void;
  onDiscard: () => void;
  label?: string;
}) {
  return (
    <View class="gap-3">
      <If when={props.message}>
        {(message) => <Banner message={message()} testID={`${props.testID}-message`} />}
      </If>
      <If when={props.dirty}>
        <Text class="px-1 text-sm text-warning-fg">{t("settings.unsaved")}</Text>
      </If>
      <ActionButton
        testID={`${props.testID}-save`}
        label={props.label ?? t("settings.save")}
        busy={props.busy}
        disabled={!props.dirty}
        onPress={props.onSave}
      />
      <If when={props.dirty}>
        <ActionButton
          testID={`${props.testID}-discard`}
          tone="ghost"
          label={t("settings.discardChanges")}
          disabled={props.busy}
          onPress={props.onDiscard}
        />
      </If>
    </View>
  );
}

/** A whole number typed by the user, or null when it is not one. */
export function parseWhole(text: string): number | null {
  const value = text.trim();
  if (!/^\d{1,9}$/.test(value)) return null;
  return Number(value);
}

/** Hundredths typed with a comma or a point ("12,5" → 1250), or null when it is not a number. */
export function parseHundredths(text: string): number | null {
  const value = text.trim().replace(/\s/g, "");
  const match = /^(\d{1,9})(?:[.,](\d{1,2}))?$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

/** Hundredths as Spanish types them: 1250 → "12,5", 1200 → "12". */
export function hundredthsText(value: number): string {
  const whole = Math.trunc(value / 100);
  const rest = value % 100;
  if (rest === 0) return String(whole);
  return `${whole},${String(rest).padStart(2, "0").replace(/0$/, "")}`;
}
