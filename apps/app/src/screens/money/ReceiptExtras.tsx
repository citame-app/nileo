/**
 * What a settled receipt still allows: a full invoice with the client's tax details, products
 * brought back to stock, and opening it in the browser for what a phone cannot do itself (paying
 * at the bank's page and printing).
 */
import { type Checkout, isSpanishTaxId, type StockReturnInput } from "@sob/contracts";
import { openUrl, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { account } from "../../auth/session";
import { requireApi } from "../../data/api";
import { me } from "../../data/workspace";
import { ActionButton, Card } from "../../ui/kit";
import { Chip } from "../booking/parts";
import { isAmbiguous, moneyFailure } from "./errors";
import { newKey, unresolvedAttempts } from "./money";
import { Banner, FIELD, Field } from "./parts";

function TextInput(props: {
  testID: string;
  label: string;
  value: string;
  maxLength: number;
  readonly?: boolean;
  keyboardType?: "number-pad";
  autoCapitalize?: "characters" | "words" | "sentences";
  onChange: (value: string) => void;
}) {
  return (
    <Field label={props.label}>
      <Input
        testID={props.testID}
        accessibilityLabel={props.label}
        value={props.value}
        readonly={props.readonly}
        onChange={(event) => props.onChange(event.value)}
        keyboardType={props.keyboardType}
        autoCapitalize={props.autoCapitalize}
        autoCorrect={false}
        maxLength={props.maxLength}
        class={`${FIELD} ${props.readonly ? "opacity-60" : ""}`}
      />
    </Field>
  );
}

/** Spaces, dots and dashes are how people write a tax ID, not part of it. */
export const plainTaxId = (value: string) => value.toUpperCase().replace(/[\s.-]/g, "");

/** A full invoice, or one that replaces the simplified invoice already issued. */
export function FullInvoice(props: { receiptId: string; onIssued: () => void }) {
  const open = signal(false);
  const name = signal("");
  const taxId = signal("");
  const address = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function issue() {
    if (busy()) return;
    if (!name().trim() || !address().trim()) {
      failure.set(t("money.invoice.incomplete"));
      return;
    }
    if (!isSpanishTaxId(plainTaxId(taxId()))) {
      failure.set(t("money.invoice.taxIdInvalid"));
      return;
    }
    busy.set(true);
    failure.set(null);
    try {
      await requireApi().fiscal.issueFull(props.receiptId, {
        name: name().trim(),
        taxId: plainTaxId(taxId()),
        address: address().trim(),
      });
      Haptics.notification("success");
      open.set(false);
      props.onIssued();
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <If
      when={open()}
      else={
        <ActionButton
          testID="money-invoice-full"
          class="mt-3"
          tone="secondary"
          label={t("money.receipt.fullInvoice")}
          onPress={() => open.set(true)}
        />
      }
    >
      <Card class="mt-3 gap-4 p-4">
        <Text class="text-sm text-muted-foreground">{t("money.invoice.help")}</Text>
        <TextInput
          testID="money-invoice-name"
          label={t("money.invoice.name")}
          value={name()}
          maxLength={120}
          autoCapitalize="words"
          onChange={(value) => name.set(value)}
        />
        <TextInput
          testID="money-invoice-tax-id"
          label={t("money.invoice.taxId")}
          value={taxId()}
          maxLength={20}
          autoCapitalize="characters"
          onChange={(value) => taxId.set(value)}
        />
        <TextInput
          testID="money-invoice-address"
          label={t("money.invoice.address")}
          value={address()}
          maxLength={300}
          autoCapitalize="sentences"
          onChange={(value) => address.set(value)}
        />
        <If when={failure()}>
          <Banner tone="danger" text={failure() ?? ""} />
        </If>
        <ActionButton
          testID="money-invoice-issue"
          label={t("money.invoice.issue")}
          busy={busy()}
          onPress={() => void issue()}
        />
        <ActionButton
          tone="ghost"
          label={t("common.cancel")}
          disabled={busy()}
          onPress={() => open.set(false)}
        />
      </Card>
    </If>
  );
}

/** Products physically brought back: only stock moves, the money is refunded apart. */
export function StockReturn(props: { receipt: Checkout }) {
  const lines = () => props.receipt.lines.filter((line) => line.kind === "product");
  // A return whose answer was lost resumes as it was sent.
  const scope = `return:${props.receipt.id}`;
  const pending = signal(unresolvedAttempts.get<StockReturnInput>(scope) ?? null);
  const open = signal(pending() !== null);
  const lineId = signal(pending()?.draft.checkoutLineId ?? lines()[0]?.id ?? "");
  const quantity = signal(String(pending()?.draft.quantity ?? 1));
  const reason = signal(pending()?.draft.reason ?? "");
  const busy = signal(false);
  const failure = signal<string | null>(pending() ? t("money.uncertain.message") : null);
  const saved = signal(false);

  async function save() {
    if (busy()) return;
    let command = pending()?.draft;
    if (!command) {
      const line = lines().find((row) => row.id === lineId());
      const units = /^\d{1,4}$/.test(quantity().trim()) ? Number(quantity()) : 0;
      if (!line || units < 1 || units > line.quantity) {
        failure.set(t("money.stockReturn.quantityInvalid"));
        return;
      }
      if (reason().trim().length < 3) {
        failure.set(t("money.refund.reasonRequired"));
        return;
      }
      const actor = me()?.user.id;
      command = {
        checkoutLineId: line.id,
        quantity: units,
        reason: reason().trim(),
        idempotencyKey: newKey(),
        ...(props.receipt.stockReturnGeneration
          ? { generation: props.receipt.stockReturnGeneration }
          : {}),
        ...(actor ? { actorUserId: actor } : {}),
      };
    }
    busy.set(true);
    failure.set(null);
    try {
      await requireApi().inventory.returnStock(command);
      unresolvedAttempts.settle(scope);
      pending.set(null);
      Haptics.notification("success");
      quantity.set("1");
      reason.set("");
      open.set(false);
      saved.set(true);
    } catch (error) {
      Haptics.notification("error");
      if (isAmbiguous(error)) {
        const attempt = { key: command.idempotencyKey, draft: command };
        unresolvedAttempts.set(scope, attempt);
        pending.set(attempt);
        failure.set(t("money.uncertain.message"));
      } else {
        unresolvedAttempts.settle(scope);
        pending.set(null);
        failure.set(moneyFailure(error));
      }
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-3 pt-3">
      <If when={saved()}>
        <Banner tone="success" text={t("money.stockReturn.done")} />
      </If>
      <If
        when={open()}
        else={
          <ActionButton
            testID="money-return"
            tone="secondary"
            label={t("money.stockReturn.action")}
            onPress={() => {
              saved.set(false);
              open.set(true);
            }}
          />
        }
      >
        <Card class="gap-4 p-4">
          <Text class="text-sm text-muted-foreground">{t("money.stockReturn.help")}</Text>
          <If when={lines().length > 1}>
            <View class="flex-row flex-wrap gap-2" role="radiogroup">
              <Each of={lines()}>
                {(line) => (
                  <Chip
                    testID={`money-return-${line().id}`}
                    selected={lineId() === line().id}
                    disabled={pending() !== null}
                    onPress={() => lineId.set(line().id)}
                  >
                    <Text
                      class={`text-sm font-medium ${lineId() === line().id ? "text-primary-foreground" : "text-foreground"}`}
                    >
                      {line().description}
                    </Text>
                  </Chip>
                )}
              </Each>
            </View>
          </If>
          <TextInput
            testID="money-return-quantity"
            label={t("money.stockReturn.quantity")}
            value={quantity()}
            maxLength={4}
            keyboardType="number-pad"
            readonly={pending() !== null}
            onChange={(value) => quantity.set(value)}
          />
          <TextInput
            testID="money-return-reason"
            label={t("money.refund.reason")}
            value={reason()}
            maxLength={300}
            autoCapitalize="sentences"
            readonly={pending() !== null}
            onChange={(value) => reason.set(value)}
          />
          <If when={failure()}>
            <Banner tone="danger" text={failure() ?? ""} />
          </If>
          <ActionButton
            testID="money-return-save"
            label={t(pending() ? "money.uncertain.retry" : "money.stockReturn.save")}
            busy={busy()}
            onPress={() => void save()}
          />
          <If when={!pending()}>
            <ActionButton
              tone="ghost"
              label={t("common.cancel")}
              disabled={busy()}
              onPress={() => open.set(false)}
            />
          </If>
        </Card>
      </If>
    </View>
  );
}

/** The receipt on the salon's website: the bank's payment page and the printer live there. */
export function OpenOnWeb(props: { receiptId: string; label: string; hint: string }) {
  const failure = signal(false);
  async function show() {
    const server = account()?.server;
    if (!server) return;
    try {
      failure.set(!(await openUrl(`${server}/admin/commerce?checkout=${props.receiptId}`)).opened);
    } catch {
      failure.set(true);
    }
  }
  return (
    <View class="gap-2 pt-3">
      <ActionButton
        testID="money-open-web"
        tone="secondary"
        label={props.label}
        onPress={() => void show()}
      />
      <Text class="px-1 text-sm text-muted-foreground">{props.hint}</Text>
      <If when={failure()}>
        <Banner tone="danger" text={t("clients.openFailed")} />
      </If>
    </View>
  );
}
