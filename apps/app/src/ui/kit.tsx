/**
 * The app's visual language over `nsh/base`'s behavior: buttons, cards, rows, badges and the
 * states a screen can be in. Colors are theme tokens only (`theme.json`), so every Nileo theme
 * and both appearances apply.
 */

import type { JSX } from "nsh";
import { colorScheme, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import type { FailureKind } from "../data/api";
import { failureKind } from "../data/api";
import { themeEffects } from "../data/preferences";
import { initials } from "../format";
import { SectionShown } from "../nav";
import { glowImage } from "../theme/tokens";

/** A press that springs: the button sinks a little under the finger and bounces back. */
const PRESS = "active:scale-95 transition-transform duration-200";

type Children = { children?: JSX.Element };

export function Screen(props: Children & { class?: string }) {
  return (
    <View
      class={`flex-1 bg-background ${props.class ?? ""}`}
      style={{ backgroundImage: glowImage(themeEffects().glow, colorScheme() === "dark") }}
    >
      {props.children}
    </View>
  );
}

/** The system header's colours on phones (`headerClass` of every page): the page's own, not the
 * platform's default tint. */
export const PAGE_HEADER = "bg-background text-foreground tint-accent-text";

/** A page's name in the system header. */
export function PageTitle(props: { children: string }) {
  return <Text class="truncate text-lg font-semibold text-foreground">{props.children}</Text>;
}

export function Card(props: Children & { class?: string }) {
  return (
    <View
      class={`rounded-(--radius-xl) border border-border ${themeEffects().glass ? "bg-card/75" : "bg-card"} ${props.class ?? ""}`}
      style={themeEffects().glass ? { backdropFilter: "blur(20px)" } : undefined}
    >
      {props.children}
    </View>
  );
}

export function SectionTitle(props: { children: string }) {
  return (
    <Text class="px-1 pb-2 pt-5 text-sm font-semibold text-muted-foreground">{props.children}</Text>
  );
}

type Tone = "primary" | "secondary" | "danger" | "ghost";

const BUTTON: Record<Tone, { box: string; label: string }> = {
  primary: {
    box: "bg-primary active:bg-primary-hover disabled:opacity-50",
    label: "text-primary-foreground",
  },
  secondary: {
    box: "border border-input bg-card active:bg-muted disabled:opacity-50",
    label: "text-foreground",
  },
  danger: {
    box: "bg-danger-soft active:opacity-80 disabled:opacity-50",
    label: "text-danger-fg",
  },
  ghost: { box: "active:bg-muted disabled:opacity-50", label: "text-accent-text" },
};

export function ActionButton(props: {
  label: string;
  onPress: () => void;
  tone?: Tone;
  busy?: boolean;
  disabled?: boolean;
  class?: string;
  testID?: string;
}) {
  const tone = () => BUTTON[props.tone ?? "primary"];
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      busy={props.busy}
      disabled={props.disabled || props.busy}
      class={`min-h-12 flex-row items-center justify-center rounded-(--radius-control) px-5 focus-visible:ring-2 focus-visible:ring-ring ${themeEffects().motion ? PRESS : ""} ${tone().box} ${props.class ?? ""}`}
    >
      <Text class={`text-base font-semibold ${tone().label}`}>
        {props.busy ? t("common.working") : props.label}
      </Text>
    </Button>
  );
}

export type PillTone = "neutral" | "accent" | "success" | "warning" | "danger";

const PILL: Record<PillTone, string> = {
  neutral: "bg-muted text-muted-foreground",
  accent: "bg-secondary text-secondary-foreground",
  success: "bg-success-soft text-success-fg",
  warning: "bg-warning-soft text-warning-fg",
  danger: "bg-danger-soft text-danger-fg",
};

export function Pill(props: { label: string; tone?: PillTone }) {
  // Read on every change: the same pill turns from "to collect" to "paid".
  const tone = (part: 0 | 1) => PILL[props.tone ?? "neutral"].split(" ")[part];
  return (
    <View class={`self-start rounded-full px-2.5 py-1 ${tone(0)}`}>
      <Text class={`text-xs font-semibold ${tone(1)}`}>{props.label}</Text>
    </View>
  );
}

export function Avatar(props: { name: string; size?: number }) {
  const size = () => props.size ?? 40;
  return (
    <View
      class="items-center justify-center rounded-full bg-secondary"
      style={{ width: size(), height: size() }}
    >
      <Text class="font-semibold text-secondary-foreground" style={{ fontSize: size() * 0.38 }}>
        {initials(props.name)}
      </Text>
    </View>
  );
}

/**
 * What a page header shows at its end, once `when` holds. NSH does not lay a header item out
 * again when its hidden section shows, so what filled it (or was restyled) meanwhile would stay
 * without a size: it is drawn only while its section is on screen, and the item keeps a little
 * width so the native bar does not drop it.
 */
export function HeaderActions(props: { when: unknown; children: JSX.Element }) {
  const shown = SectionShown();
  return (
    <View class="min-w-px flex-row items-center gap-1">
      <If when={shown() && props.when}>{props.children}</If>
    </View>
  );
}

/** A pressable row of a grouped list: a title, an optional subtitle and what trails it. */
export function Row(props: {
  title: string;
  subtitle?: string;
  trailing?: JSX.Element;
  leading?: JSX.Element;
  onPress?: () => void;
  selected?: boolean;
  destructive?: boolean;
  testID?: string;
}) {
  const content = (
    <View class="min-h-14 flex-row items-center gap-3 px-4 py-3">
      {props.leading}
      <View class="flex-1 gap-0.5">
        <Text class={`text-base ${props.destructive ? "text-danger-fg" : "text-foreground"}`}>
          {props.title}
        </Text>
        <If when={props.subtitle}>
          <Text class="text-sm text-muted-foreground">{props.subtitle}</Text>
        </If>
      </View>
      {props.trailing}
      <If when={props.selected}>
        <Text class="text-base font-semibold text-accent-text">✓</Text>
      </If>
      <If when={props.selected === false && !props.trailing}>
        <View class="h-5 w-5 rounded-full border border-input" />
      </If>
      <If
        when={
          props.onPress && !props.trailing && props.selected === undefined && !props.destructive
        }
      >
        <Text class="text-2xl text-muted-foreground">›</Text>
      </If>
    </View>
  );
  return (
    <If when={props.onPress} else={content}>
      <Button
        testID={props.testID}
        onPress={() => props.onPress?.()}
        selected={props.selected}
        class="active:bg-muted focus-visible:bg-muted"
      >
        {content}
      </Button>
    </If>
  );
}

export function Divider() {
  return <View class="ml-4 h-px bg-border" />;
}

export function EmptyState(props: { title: string; message?: string; action?: JSX.Element }) {
  return (
    <View class="flex-1 items-center justify-center gap-2 px-8 py-16">
      <Text class="text-center text-lg font-semibold text-foreground">{props.title}</Text>
      <If when={props.message}>
        <Text class="text-center text-sm text-muted-foreground">{props.message}</Text>
      </If>
      <If when={props.action}>
        <View class="pt-3">{props.action}</View>
      </If>
    </View>
  );
}

const FAILURE_TEXT: Record<FailureKind, () => string> = {
  offline: () => t("errors.offline"),
  conflict: () => t("errors.conflict"),
  forbidden: () => t("errors.forbidden"),
  not_found: () => t("errors.notFound"),
  rate_limited: () => t("errors.rateLimited"),
  busy: () => t("errors.busy"),
  other: () => t("errors.other"),
};

export const failureText = (error: unknown) => FAILURE_TEXT[failureKind(error)]();

export function ErrorState(props: { error: unknown; onRetry?: () => void }) {
  return (
    <EmptyState
      title={t("errors.title")}
      message={failureText(props.error)}
      action={
        props.onRetry ? (
          <ActionButton tone="secondary" label={t("common.retry")} onPress={props.onRetry} />
        ) : undefined
      }
    />
  );
}

export function Loading() {
  return (
    <View class="flex-1 items-center justify-center py-16" accessibilityLiveRegion="polite">
      <Text class="text-sm text-muted-foreground">{t("common.loading")}</Text>
    </View>
  );
}

/** A segmented choice: a few options side by side, one selected. */
export function Segmented<T extends string>(props: {
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <View class="flex-row rounded-(--radius-control) bg-muted p-1" role="radiogroup">
      <Each of={props.options}>
        {(option) => (
          <Button
            role="radio"
            selected={props.value === option().value}
            onPress={() => props.onChange(option().value)}
            class={`flex-1 items-center rounded-(--radius-control) py-2 selected:bg-card ${themeEffects().motion ? "transition-colors duration-200" : ""}`}
          >
            <Text
              class={`text-sm ${props.value === option().value ? "font-semibold text-foreground" : "text-muted-foreground"}`}
            >
              {option().label}
            </Text>
          </Button>
        )}
      </Each>
    </View>
  );
}
