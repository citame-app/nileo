/**
 * "Consumo interno": the basket's products taken from stock as used by the salon, with who used
 * them, the client if any and a note. No receipt or payment is created. One key per sheet, so a
 * retry after a lost answer does not take the products twice.
 */
import { Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import { ActionButton, Card, Divider, Row } from "../../ui/kit";
import { activeStaff, StaffChoice } from "../staff-choice";
import { moneyFailure } from "./errors";
import { newKey } from "./money";
import { Banner, FIELD, Field } from "./parts";

export interface InternalUseItem {
  productId: string;
  name: string;
  quantity: number;
}

/** The basket's products as internal use lines; services and free lines are left out. */
export function internalUseItems(
  items: readonly { kind: string; id?: string; name: string; quantity: number }[],
): InternalUseItem[] {
  const lines = new Map<string, InternalUseItem>();
  for (const item of items) {
    if (item.kind !== "product" || !item.id) continue;
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) continue;
    const previous = lines.get(item.id);
    lines.set(item.id, {
      productId: item.id,
      name: item.name,
      quantity: (previous?.quantity ?? 0) + item.quantity,
    });
  }
  return [...lines.values()].slice(0, 50);
}

export function InternalUseForm(props: {
  items: readonly InternalUseItem[];
  clientId?: string | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const staff = activeStaff(() => permissions()?.writeInventory === true);
  const staffId = signal<string | null>(null);
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const key = newKey();

  async function save() {
    if (busy() || props.items.length === 0) return;
    busy.set(true);
    failure.set(null);
    const who = staffId();
    try {
      await requireApi().inventory.internalUse({
        lines: props.items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
        reason: reason().trim(),
        ...(who ? { staffId: who } : {}),
        ...(props.clientId ? { clientId: props.clientId } : {}),
        idempotencyKey: key,
      });
      Haptics.notification("success");
      props.onDone();
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Scroll contentClass="gap-4 p-5 pb-8" keyboardShouldPersistTaps="handled">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Text class="text-xl font-display font-semibold text-foreground">{t("money.internalUse.title")}</Text>
      <Text class="text-sm text-muted-foreground">{t("money.internalUse.lead")}</Text>
      <Card>
        <Each of={props.items}>
          {(item, index) => (
            <View>
              <If when={index() > 0}>
                <Divider />
              </If>
              <Row
                title={item().name}
                trailing={<Text class="text-base text-foreground">{`× ${item().quantity}`}</Text>}
              />
            </View>
          )}
        </Each>
      </Card>
      <If when={staff()}>
        {(members) => (
          <StaffChoice
            testID="internal-use-staff"
            label={t("money.internalUse.staff")}
            noneLabel={t("money.internalUse.noStaff")}
            staff={members()}
            value={staffId()}
            onChange={(id) => staffId.set(id)}
          />
        )}
      </If>
      <Field label={t("money.internalUse.reason")} hint={t("money.internalUse.reasonHint")}>
        <Input
          testID="internal-use-reason"
          accessibilityLabel={t("money.internalUse.reason")}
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
        testID="internal-use-save"
        label={t("money.internalUse.submit")}
        busy={busy()}
        disabled={props.items.length === 0}
        onPress={() => void save()}
      />
      <ActionButton tone="ghost" label={t("common.cancel")} onPress={props.onClose} />
    </Scroll>
  );
}
