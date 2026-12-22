/**
 * What the client already has, spent on a receipt: a visit of a pass or membership (bono) as a
 * tender, and points or a promotion code as a discount. Both are quoted by the API first; the
 * page only confirms what the API said and sends it back with an idempotency key.
 */
import { type Checkout, rewardChoiceSchema } from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { ActionButton, Card, Divider, Row, SectionTitle, Segmented } from "../../ui/kit";
import { isAmbiguous, moneyFailure } from "./errors";
import { euros, newKey } from "./money";
import { Banner, FIELD, Field } from "./parts";

/** The client's passes that cover a service of this receipt, one row per visit it can pay. */
export function PassRedeem(props: { receipt: Checkout; onPaid: () => void }) {
  const eligible = resource(
    () => props.receipt.id,
    (id) => requireApi().passes.eligible(id, "admin"),
  );
  const busy = signal<string | null>(null);
  const failure = signal<string | null>(null);
  const keys = new Map<string, string>();

  const options = () =>
    (eligible()?.eligible ?? []).flatMap((pass) =>
      pass.lines.map((line) => ({ key: `${pass.period.id}:${line.id}`, pass, line })),
    );

  async function redeem(option: ReturnType<typeof options>[number]) {
    if (busy() !== null) return;
    // Busy from the confirmation on: a second tap cannot ask (and redeem) twice.
    busy.set(option.key);
    const { action } = await AlertDialog.show({
      title: t("money.redeem.passConfirmTitle"),
      description: t("money.redeem.passConfirmMessage", {
        pass: option.pass.name,
        service: option.line.description,
        amount: euros(option.line.amountCents),
      }),
      actions: [
        { id: "back", label: t("common.cancel"), role: "cancel" },
        { id: "redeem", label: t("money.redeem.passAction") },
      ],
    });
    if (action !== "redeem") {
      busy.set(null);
      return;
    }
    const key = keys.get(option.key) ?? newKey();
    keys.set(option.key, key);
    failure.set(null);
    try {
      await requireApi().commerce.pay(
        props.receipt.id,
        {
          method: option.pass.kind,
          passPeriodId: option.pass.period.id,
          checkoutLineId: option.line.id,
          amountCents: option.line.amountCents,
          idempotencyKey: key,
        },
        "admin",
      );
      keys.delete(option.key);
      Haptics.notification("success");
      props.onPaid();
    } catch (error) {
      Haptics.notification("error");
      if (!isAmbiguous(error)) keys.delete(option.key);
      failure.set(moneyFailure(error));
      void eligible.refetch();
    } finally {
      busy.set(null);
    }
  }

  return (
    <If when={options().length > 0}>
      <View>
        <SectionTitle>{t("money.redeem.passTitle")}</SectionTitle>
        <Card>
          <Each of={options()}>
            {(option, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  title={`${option().pass.name} · ${option().line.description}`}
                  subtitle={euros(option().line.amountCents)}
                  trailing={
                    <ActionButton
                      testID={`money-redeem-pass-${option().line.id}`}
                      tone="secondary"
                      label={t("money.redeem.passAction")}
                      busy={busy() === option().key}
                      disabled={busy() !== null}
                      onPress={() => void redeem(option())}
                    />
                  }
                />
              </View>
            )}
          </Each>
        </Card>
        <If when={failure()}>
          <View class="pt-2">
            <Banner tone="danger" text={failure() ?? ""} />
          </View>
        </If>
      </View>
    </If>
  );
}

type RewardKind = "promotion" | "points";

/** A promotion code or the client's points, as a discount on a receipt not yet paid. */
export function RewardRedeem(props: { receipt: Checkout; onApplied: (receipt: Checkout) => void }) {
  /** Folded until asked for: most receipts have no discount, and charging must stay in view. */
  const open = signal(false);
  const kind = signal<RewardKind>("promotion");
  const code = signal("");
  const points = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const statement = resource(
    () => props.receipt.clientId,
    (clientId) =>
      requireApi()
        .rewards.statement("admin", clientId)
        .catch(() => null),
  );
  let key = newKey();
  const edited = () => {
    key = newKey();
    failure.set(null);
  };

  function choice() {
    return rewardChoiceSchema.safeParse(
      kind() === "points"
        ? { kind: "points", points: /^\d+$/.test(points().trim()) ? Number(points().trim()) : 0 }
        : { kind: "promotion", code: code().trim() },
    );
  }

  async function apply() {
    const parsed = choice();
    if (!parsed.success) {
      failure.set(
        kind() === "points" ? t("money.redeem.pointsInvalid") : t("money.redeem.codeInvalid"),
      );
      Haptics.notification("error");
      return;
    }
    if (busy()) return;
    busy.set(true);
    failure.set(null);
    try {
      const api = requireApi().rewards;
      const quote = await api.quote(props.receipt.id, parsed.data, "admin");
      // Still busy while the confirmation shows: a second tap cannot ask (and apply) twice.
      const { action } = await AlertDialog.show({
        title: t("money.redeem.rewardConfirmTitle", { amount: euros(quote.discountCents) }),
        description: t("money.redeem.rewardConfirmMessage", {
          name: quote.name,
          total: euros(quote.newTotalCents),
        }),
        actions: [
          { id: "back", label: t("common.cancel"), role: "cancel" },
          { id: "apply", label: t("money.redeem.rewardAction") },
        ],
      });
      if (action !== "apply") return;
      const updated = await api.apply(
        props.receipt.id,
        parsed.data.kind === "points"
          ? {
              kind: "points",
              points: parsed.data.points,
              expectedTotalCents: quote.currentTotalCents,
              expectedDiscountCents: quote.discountCents,
              idempotencyKey: key,
            }
          : {
              kind: "promotion",
              code: parsed.data.code,
              expectedTotalCents: quote.currentTotalCents,
              expectedDiscountCents: quote.discountCents,
              idempotencyKey: key,
              ...(quote.promotionVersion
                ? { expectedPromotionVersion: quote.promotionVersion }
                : {}),
            },
        "admin",
      );
      key = newKey();
      code.set("");
      points.set("");
      Haptics.notification("success");
      props.onApplied(updated);
    } catch (error) {
      Haptics.notification("error");
      if (!isAmbiguous(error)) key = newKey();
      failure.set(moneyFailure(error));
    } finally {
      busy.set(false);
    }
  }

  const form = (
    <View class="gap-3 pt-2">
      <SectionTitle>{t("money.redeem.rewardTitle")}</SectionTitle>
      <If when={statement()?.policy.enabled}>
        <Segmented<RewardKind>
          options={[
            { value: "promotion", label: t("money.redeem.promotion") },
            { value: "points", label: t("money.redeem.points") },
          ]}
          value={kind()}
          onChange={(value) => {
            kind.set(value);
            edited();
          }}
        />
      </If>
      <If
        when={kind() === "points"}
        else={
          <Field label={t("money.redeem.code")}>
            <Input
              testID="money-redeem-code"
              accessibilityLabel={t("money.redeem.code")}
              value={code()}
              onChange={(event) => {
                code.set(event.value);
                edited();
              }}
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={40}
              class={FIELD}
            />
          </Field>
        }
      >
        <Field
          label={t("money.redeem.pointsLabel")}
          hint={t("money.redeem.available", {
            points: new Intl.NumberFormat(displayLocale()).format(
              statement()?.availablePoints ?? 0,
            ),
          })}
        >
          <Input
            testID="money-redeem-points"
            accessibilityLabel={t("money.redeem.pointsLabel")}
            value={points()}
            onChange={(event) => {
              points.set(event.value);
              edited();
            }}
            keyboardType="number-pad"
            maxLength={7}
            class={FIELD}
          />
        </Field>
      </If>
      <If when={failure()}>
        <Banner tone="danger" text={failure() ?? ""} />
      </If>
      <ActionButton
        testID="money-redeem-apply"
        tone="secondary"
        label={t("money.redeem.rewardCheck")}
        busy={busy()}
        onPress={() => void apply()}
      />
      <Text class="text-sm text-muted-foreground">{t("money.redeem.rewardHint")}</Text>
    </View>
  );
  return (
    <If
      when={open()}
      else={
        <View class="pt-5">
          <Card>
            <Row
              testID="money-redeem-open"
              title={t("money.redeem.rewardTitle")}
              onPress={() => open.set(true)}
            />
          </Card>
        </View>
      }
    >
      {form}
    </If>
  );
}
