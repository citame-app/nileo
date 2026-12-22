/** The amount sent to a card terminal or cash machine: waiting, refused, or to be reviewed. */
import type { TerminalCharge } from "@sob/contracts";
import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { ActionButton } from "../../ui/kit";
import { moneyFailure } from "./errors";
import { euros } from "./money";
import { Banner } from "./parts";

type Action = "cancel" | "record" | "resolve";

export function TerminalStatus(props: {
  charge: TerminalCharge;
  onChanged: (charge: TerminalCharge) => void;
}) {
  const busy = signal<Action | null>(null);
  const failure = signal<string | null>(null);
  const amount = () => euros(props.charge.amountCents);
  const mismatch = () => props.charge.message === "amount_mismatch";

  async function act(action: Action) {
    if (busy()) return;
    busy.set(action);
    failure.set(null);
    try {
      const { commerce } = requireApi();
      props.onChanged(
        action === "cancel"
          ? await commerce.cancelTerminalCharge(props.charge.id)
          : await commerce.settleTerminalCharge(props.charge.id, action),
      );
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
    } finally {
      busy.set(null);
    }
  }

  function ended(): string | null {
    switch (props.charge.status) {
      case "declined":
        return props.charge.message
          ? `${t("money.terminal.declined")}: ${props.charge.message}`
          : t("money.terminal.declined");
      case "expired":
        return t("money.terminal.expired");
      case "failed":
        return t("money.terminal.failed");
      case "cancelled":
        return t("money.terminal.cancelled");
      default:
        return null;
    }
  }

  return (
    <View class="gap-3 pt-4">
      <If when={props.charge.status === "waiting"}>
        <View
          testID="money-terminal-waiting"
          class="gap-3 rounded-(--radius-xl) bg-muted p-4"
          accessibilityLiveRegion="polite"
        >
          <Text class="text-base font-semibold text-foreground">
            {t("money.terminal.waiting", { amount: amount() })}
          </Text>
          <Text class="text-sm text-muted-foreground">{t("money.terminal.waitingHelp")}</Text>
          <ActionButton
            testID="money-terminal-cancel"
            tone="secondary"
            label={t("common.cancel")}
            busy={busy() === "cancel"}
            onPress={() => void act("cancel")}
          />
        </View>
      </If>
      <If when={props.charge.status === "unrecorded"}>
        <Banner
          tone="warning"
          text={t(mismatch() ? "money.terminal.mismatch" : "money.terminal.unrecorded", {
            amount: amount(),
          })}
        />
        <If when={!mismatch()}>
          <ActionButton
            testID="money-terminal-record"
            label={t("money.terminal.record")}
            busy={busy() === "record"}
            disabled={busy() !== null}
            onPress={() => void act("record")}
          />
        </If>
        <ActionButton
          testID="money-terminal-resolve"
          tone="secondary"
          label={t("money.terminal.resolve")}
          busy={busy() === "resolve"}
          disabled={busy() !== null}
          onPress={() => void act("resolve")}
        />
      </If>
      <If when={ended()}>
        <Banner tone="info" text={ended() ?? ""} />
      </If>
      <If when={failure()}>
        <Banner tone="danger" text={failure() ?? ""} />
      </If>
    </View>
  );
}
