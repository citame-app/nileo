/**
 * "Tasas de cancelación": late-cancellation and no-show fees the deposit did not cover. Staff
 * charge them on a receipt of their own or waive them with a reason; the card is never charged
 * automatically.
 */
import type { CancellationFee } from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { Input, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime, sentenceCase } from "../../format";
import { useNav } from "../../nav";
import { ActionButton, Card, Divider, Row, SectionTitle } from "../../ui/kit";
import { moneyFailure } from "./errors";
import { euros, newKey, onMoneyChanged } from "./money";
import { Banner, FIELD, Field } from "./parts";

export function feeKindLabel(fee: Pick<CancellationFee, "kind">): string {
  return fee.kind === "no_show" ? t("money.fees.noShow") : t("money.fees.late");
}

export function CancellationFees() {
  const nav = useNav();
  const fees = resource(() =>
    requireApi()
      .commerce.cancellationFees({ status: "pending" })
      .catch(() => ({ fees: [] as CancellationFee[] })),
  );
  onMoneyChanged(() => fees.refetch());
  const busy = signal<string | null>(null);
  const failure = signal<string | null>(null);
  const waiving = signal<CancellationFee | null>(null);

  async function charge(fee: CancellationFee) {
    if (busy()) return;
    busy.set(fee.id);
    failure.set(null);
    try {
      const receipt = await requireApi().commerce.chargeCancellationFee(fee.id, newKey());
      nav.push({ kind: "money.receipt", id: receipt.id });
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
    } finally {
      busy.set(null);
    }
  }

  return (
    <If when={(fees()?.fees.length ?? 0) > 0}>
      <View testID="money-fees" class="gap-2 pt-4">
        <SectionTitle>{t("money.fees.title")}</SectionTitle>
        <If when={failure()}>
          <Banner tone="danger" text={failure() ?? ""} />
        </If>
        <Card>
          <Each of={fees()?.fees ?? []}>
            {(fee, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  testID={`money-fee-${fee().id}`}
                  title={`${fee().clientName} · ${feeKindLabel(fee())}`}
                  subtitle={`${sentenceCase(formatDateTime(fee().startsAt, displayLocale(), timeZone()))} · ${
                    fee().coveredCents > 0
                      ? t("money.fees.covered", { amount: euros(fee().coveredCents) })
                      : fee().serviceNames.join(", ")
                  }`}
                  trailing={
                    <Text class="text-base font-semibold text-foreground">
                      {euros(fee().amountCents)}
                    </Text>
                  }
                />
                <View class="flex-row gap-2 px-4 pb-3">
                  <ActionButton
                    testID={`money-fee-charge-${fee().id}`}
                    tone="secondary"
                    label={t("money.fees.charge")}
                    busy={busy() === fee().id}
                    onPress={() => void charge(fee())}
                  />
                  <If when={permissions()?.refunds}>
                    <ActionButton
                      testID={`money-fee-waive-${fee().id}`}
                      tone="ghost"
                      label={t("money.fees.waive")}
                      onPress={() => waiving.set(fee())}
                    />
                  </If>
                </View>
              </View>
            )}
          </Each>
        </Card>
        <Sheet
          open={waiving() !== null}
          onOpenChange={(event) => {
            if (!event.open) waiving.set(null);
          }}
          closeOnSwipe
          accessibilityLabel={t("money.fees.waive")}
          popupClass="max-h-[90%] rounded-t-(--radius-xl) bg-card"
          backdropClass="bg-black/40"
        >
          <If when={waiving()}>
            {(fee) => (
              <WaiveForm
                fee={fee()}
                onDone={() => {
                  waiving.set(null);
                  Haptics.notification("success");
                  void fees.refetch();
                }}
              />
            )}
          </If>
        </Sheet>
      </View>
    </If>
  );
}

function WaiveForm(props: { fee: CancellationFee; onDone: () => void }) {
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function waive() {
    const text = reason().trim();
    if (busy()) return;
    if (text.length < 3) {
      failure.set(t("money.fees.reasonRequired"));
      return;
    }
    busy.set(true);
    failure.set(null);
    try {
      await requireApi().commerce.waiveCancellationFee(props.fee.id, text);
      props.onDone();
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4 p-5">
      <Text class="text-lg font-semibold text-foreground">
        {t("money.fees.waiveTitle", { amount: euros(props.fee.amountCents) })}
      </Text>
      <Field label={t("money.fees.reason")} hint={t("money.fees.reasonHint")}>
        <Input
          testID="money-fee-reason"
          accessibilityLabel={t("money.fees.reason")}
          value={reason()}
          onChange={(event) => reason.set(event.value)}
          maxLength={300}
          class={FIELD}
        />
      </Field>
      <If when={failure()}>
        <Banner tone="danger" text={failure() ?? ""} />
      </If>
      <ActionButton
        testID="money-fee-waive-confirm"
        tone="danger"
        label={t("money.fees.waive")}
        busy={busy()}
        onPress={() => void waive()}
      />
    </View>
  );
}
