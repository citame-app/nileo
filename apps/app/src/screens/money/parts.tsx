/** Small pieces the money pages share: a labelled field, an amount field, a day switcher, banners. */
import type { JSX } from "nsh";
import { Text, View } from "nsh";
import { Button, Input, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { displayLocale } from "../../data/preferences";
import { addDays, formatDay, sentenceCase } from "../../format";
import { salonToday } from "../booking/parts";
import { PAGE_HEADER, PageTitle } from "../../ui/kit";

export const FIELD =
  "min-h-12 rounded-(--radius-lg) border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground";

/** A page of the money area: the system header on phones, a title bar on desktops. */
export function MoneyPage(props: {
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
      {props.children}
    </NavPage>
  );
}

export function Field(props: { label: string; hint?: string; children: JSX.Element }) {
  return (
    <View class="gap-1.5">
      <Text class="text-sm font-medium text-foreground">{props.label}</Text>
      {props.children}
      <If when={props.hint}>
        <Text class="text-sm text-muted-foreground">{props.hint}</Text>
      </If>
    </View>
  );
}

/** An amount in euros, typed with the keyboard's decimal pad. */
export function AmountInput(props: {
  testID: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  readonly?: boolean;
}) {
  return (
    <Input
      testID={props.testID}
      accessibilityLabel={props.label}
      value={props.value}
      onChange={(event) => props.onChange(event.value)}
      placeholder={props.placeholder ?? "0,00"}
      keyboardType="decimal-pad"
      autoCorrect={false}
      readonly={props.readonly}
      maxLength={16}
      class={`${FIELD} ${props.readonly ? "opacity-60" : ""}`}
    />
  );
}

/** A label and an amount on one line, as a receipt's totals read. */
export function TotalRow(props: {
  label: string;
  value: string;
  strong?: boolean;
  testID?: string;
}) {
  return (
    <View class="flex-row items-center justify-between gap-3 px-4 py-2">
      <Text
        class={
          props.strong ? "text-base font-semibold text-foreground" : "text-sm text-muted-foreground"
        }
      >
        {props.label}
      </Text>
      <Text
        testID={props.testID}
        class={props.strong ? "text-lg font-semibold text-foreground" : "text-base text-foreground"}
      >
        {props.value}
      </Text>
    </View>
  );
}

export function Banner(props: { tone: "danger" | "warning" | "success" | "info"; text: string }) {
  const box = {
    danger: "bg-danger-soft",
    warning: "bg-warning-soft",
    success: "bg-success-soft",
    info: "bg-muted",
  }[props.tone];
  const fg = {
    danger: "text-danger-fg",
    warning: "text-warning-fg",
    success: "text-success-fg",
    info: "text-muted-foreground",
  }[props.tone];
  return (
    <View
      class={`rounded-(--radius-lg) p-3 ${box}`}
      accessibilityLiveRegion={props.tone === "danger" ? "assertive" : "polite"}
    >
      <Text class={`text-sm ${fg}`}>{props.text}</Text>
    </View>
  );
}

/** The salon's day shown, with the previous and next day beside it. */
export function DayNav(props: { value: string; onChange: (date: string) => void; testID: string }) {
  const isToday = () => props.value === salonToday();
  return (
    <View class="flex-row items-center gap-2">
      <Button
        testID={`${props.testID}-previous`}
        accessibilityLabel={t("money.previousDay")}
        onPress={() => props.onChange(addDays(props.value, -1))}
        hitSlop={8}
        class="h-11 w-11 items-center justify-center rounded-full active:bg-muted"
      >
        <Text class="text-2xl text-foreground">‹</Text>
      </Button>
      <Button
        testID={`${props.testID}-today`}
        accessibilityLabel={t("money.today")}
        onPress={() => props.onChange(salonToday())}
        class="flex-1 items-center rounded-(--radius-lg) py-2 active:bg-muted"
      >
        <Text class="text-base font-semibold text-foreground">
          {isToday()
            ? t("money.todayLabel")
            : sentenceCase(formatDay(props.value, displayLocale()))}
        </Text>
      </Button>
      <Button
        testID={`${props.testID}-next`}
        accessibilityLabel={t("money.nextDay")}
        onPress={() => props.onChange(addDays(props.value, 1))}
        hitSlop={8}
        class="h-11 w-11 items-center justify-center rounded-full active:bg-muted"
      >
        <Text class="text-2xl text-foreground">›</Text>
      </Button>
    </View>
  );
}
