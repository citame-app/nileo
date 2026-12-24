/** How the counter collects: the salon's payment methods as tiles, each with its icon. */
import {
  COUNTER_KIND_METHOD,
  type CounterPaymentMethod,
  type PaymentCapabilities,
} from "@sob/contracts";
import type { ImageAsset } from "nsh";
import { Image, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import banknote from "../../../assets/payment/banknote.svg";
import cardTerminal from "../../../assets/payment/card-terminal.svg";
import creditCard from "../../../assets/payment/credit-card.svg";
import gift from "../../../assets/payment/gift.svg";
import landmark from "../../../assets/payment/landmark.svg";
import smartphone from "../../../assets/payment/smartphone.svg";
import wallet from "../../../assets/payment/wallet.svg";
import { methodLabel } from "./method";

export interface MethodOption {
  /** "cash", "external_card", "gift_card", or `counter:<id>` for one of the salon's methods. */
  value: string;
  label: string;
  method: "cash" | "external_card" | "external_other" | "gift_card";
  counter?: CounterPaymentMethod;
}

/** The enabled counter methods; older servers list none and get cash and card. */
export function counterOptions(
  methods: PaymentCapabilities["counterMethods"] | undefined,
): MethodOption[] {
  if (!methods)
    return [
      { value: "cash", label: t("money.method.cash"), method: "cash" },
      { value: "external_card", label: t("money.method.card"), method: "external_card" },
    ];
  return methods
    .filter((entry) => entry.enabled)
    .map((entry) => {
      const method = COUNTER_KIND_METHOD[entry.kind];
      return {
        value: `counter:${entry.id}`,
        label: methodLabel(method, entry.name),
        method,
        counter: entry,
      };
    });
}

/** Its kind first, then what its name says. */
export function methodIcon(option: MethodOption): ImageAsset {
  if (/bizum|m[oó]vil|mobile/i.test(option.label)) return smartphone;
  switch (option.method) {
    case "cash":
      return banknote;
    case "external_card":
      return option.counter?.terminal ? cardTerminal : creditCard;
    case "gift_card":
      return gift;
    default:
      return /transfer|banc|bank/i.test(option.label) ? landmark : wallet;
  }
}

export function MethodChoice(props: {
  options: readonly MethodOption[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <View class="flex-row flex-wrap gap-2" role="radiogroup">
      <Each of={props.options}>
        {(option) => {
          const selected = () => props.value === option().value;
          return (
            <Button
              testID={`money-method-${option().value}`}
              role="radio"
              accessibilityLabel={option().label}
              selected={selected()}
              onPress={() => props.onChange(option().value)}
              class={`min-h-14 min-w-36 flex-1 flex-row items-center gap-3 rounded-(--radius-lg) border px-3 py-2 ${
                selected() ? "border-primary bg-secondary" : "border-input bg-card active:bg-muted"
              }`}
            >
              <Image
                src={methodIcon(option())}
                class={`h-5 w-5 ${selected() ? "tint-secondary-foreground" : "tint-muted-foreground"}`}
              />
              <Text
                class={`flex-1 text-base ${
                  selected()
                    ? "font-semibold text-secondary-foreground"
                    : "font-medium text-foreground"
                }`}
              >
                {option().label}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}
