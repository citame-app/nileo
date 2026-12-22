/**
 * One gift card: what is left on it, until when, who it is for, its code (shown on demand), what
 * moved its balance, and, for whoever may refund, a new expiry or a new code. A pending card waits
 * for its receipt to be charged at the checkout.
 */
import type { GiftCard } from "@sob/contracts";
import { Clipboard, computed, resource, Scroll, signal, Text, View } from "nsh";
import { NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  Divider,
  ErrorState,
  failureText,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Pill,
  Row,
  Screen,
  SectionTitle,
} from "../../ui/kit";
import { GIFT_STATUS } from "./GiftCards";
import {
  confirm,
  dateTime,
  type Expiry,
  ExpiryChooser,
  endOfDay,
  euros,
  Field,
  Figure,
  FormActions,
  FormSheet,
  lastDay,
  Message,
  shortDate,
} from "./shared";

type Movement = Awaited<
  ReturnType<ReturnType<typeof requireApi>["giftCards"]["movements"]>
>["movements"][number];

const MOVEMENT: Record<Movement["kind"], () => string> = {
  activation: () => t("sales.gift.movement.activation"),
  redemption: () => t("sales.gift.movement.redemption"),
  redemption_refund: () => t("sales.gift.movement.redemptionRefund"),
  purchase_refund: () => t("sales.gift.movement.purchaseRefund"),
  purchase_refund_reversal: () => t("sales.gift.movement.purchaseRefundReversal"),
};

/** "ABCD-1234-…": a code in groups of four, easier to read out. */
export const groupedCode = (code: string) => code.match(/.{1,4}/g)?.join(" ") ?? code;

export function GiftCardDetail(props: { id: string }) {
  const nav = useNav();
  const card = resource(
    () => props.id,
    (id) => requireApi().giftCards.get(id, "admin"),
  );
  const page = signal(1);
  let collected: Movement[] = [];
  const history = resource(
    () => (card() ? { page: page(), version: card()?.version } : null),
    async (query) => {
      const result = await requireApi().giftCards.movements(props.id, "admin", query.page);
      const kept =
        query.page === 1
          ? []
          : collected.filter((m) => !result.movements.some((r) => r.id === m.id));
      collected = [...kept, ...result.movements];
      return { ...result, movements: collected };
    },
  );
  const hasMore = computed(() => {
    const current = history();
    return current
      ? current.pagination.page * current.pagination.pageSize < current.pagination.total
      : false;
  });
  const code = signal<string | null>(null);
  const revealing = signal(false);
  const copied = signal(false);
  const notice = signal<{ text: string; tone: "danger" | "success" } | null>(null);
  const editing = signal<"expiry" | "reissue" | null>(null);
  const canManage = () => permissions()?.refunds === true;

  async function reload() {
    page.set(1);
    await card.refetch();
  }

  async function reveal() {
    if (code()) return code.set(null);
    revealing.set(true);
    notice.set(null);
    try {
      const shown = await requireApi().giftCards.reveal(props.id, "admin");
      code.set(shown.code);
    } catch (error) {
      Haptics.notification("error");
      notice.set({ text: failureText(error), tone: "danger" });
    } finally {
      revealing.set(false);
    }
  }

  async function copy(value: string) {
    try {
      const result = await Clipboard.writeText(value);
      copied.set(result !== "failed");
      if (result !== "failed") Haptics.notification("success");
    } catch {
      copied.set(false);
    }
  }

  /** After a change: the card as it is now, and what happened. */
  async function changed(text: string) {
    Haptics.notification("success");
    editing.set(null);
    code.set(null);
    notice.set({ text, tone: "success" });
    await reload();
  }

  async function refused(error: unknown) {
    Haptics.notification("error");
    if (failureKind(error) === "conflict") {
      editing.set(null);
      notice.set({ text: failureText(error), tone: "danger" });
      await reload();
      return;
    }
    throw error;
  }

  async function saveExpiry(current: GiftCard, expiry: Expiry, reason: string) {
    try {
      await requireApi().giftCards.expiry(
        current.id,
        {
          expiresAt: expiry.kind === "day" ? endOfDay(expiry.date) : null,
          reason,
          version: current.version,
        },
        "admin",
      );
    } catch (error) {
      return refused(error);
    }
    await changed(t("sales.gift.expiryChanged"));
  }

  async function reissue(current: GiftCard, reason: string) {
    const go = await confirm({
      title: t("sales.gift.reissueTitle"),
      message: t("sales.gift.reissueMessage"),
      action: t("sales.gift.reissue"),
      destructive: true,
    });
    if (!go) return;
    try {
      await requireApi().giftCards.reissue(
        current.id,
        { reason, version: current.version },
        "admin",
      );
    } catch (error) {
      return refused(error);
    }
    await changed(t("sales.gift.reissued"));
  }

  return (
    <NavPage
      testID="gift-card"
      headerTitle={<PageTitle>{card()?.label || t("sales.gift.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
    >
      <Screen>
        <If
          when={card()}
          else={
            <If when={card.error()} else={<Loading />}>
              <ErrorState error={card.error()} onRetry={card.refetch} />
            </If>
          }
        >
          {(loaded) => (
            <Scroll class="flex-1" contentClass="p-4 pb-12" onRefresh={() => void reload()}>
              <View class="gap-2 pb-2">
                <Text class="text-2xl font-semibold text-foreground">
                  {loaded().label || t("sales.gift.untitled")}
                </Text>
                <View class="flex-row items-center gap-2">
                  <Pill
                    label={GIFT_STATUS[loaded().status].label()}
                    tone={GIFT_STATUS[loaded().status].tone}
                  />
                  <Text class="text-sm text-muted-foreground">{`•••• ${loaded().codeLast4}`}</Text>
                </View>
              </View>

              <If when={notice()}>
                {(shown) => (
                  <View class="pb-2">
                    <Message text={shown().text} tone={shown().tone} />
                  </View>
                )}
              </If>

              <If when={loaded().status === "pending"}>
                <View class="gap-3">
                  <Message
                    tone="warning"
                    text={t("sales.gift.pendingHelp", {
                      amount: euros(loaded().purchasePriceCents ?? loaded().amountCents),
                    })}
                  />
                  <ActionButton
                    testID="gift-charge"
                    label={t("sales.charge")}
                    onPress={() => nav.push({ kind: "money.receipt", id: loaded().checkoutId })}
                  />
                </View>
              </If>

              <View class="flex-row flex-wrap gap-3 pt-3">
                <Figure
                  testID="gift-available"
                  label={t("sales.gift.available")}
                  value={euros(loaded().availableCents)}
                />
                <Figure label={t("sales.gift.value")} value={euros(loaded().amountCents)} />
              </View>

              <SectionTitle>{t("sales.gift.details")}</SectionTitle>
              <Card>
                <Row
                  title={
                    loaded().expiresAt
                      ? t("sales.gift.validUntil", {
                          date: shortDate(loaded().expiresAt as string),
                        })
                      : loaded().offerValidityDays
                        ? t("sales.gift.validDays", { days: loaded().offerValidityDays ?? 0 })
                        : t("sales.gift.noExpiry")
                  }
                  subtitle={t("sales.gift.validity")}
                />
                <If when={loaded().reservedCents > 0}>
                  <Divider />
                  <Row title={euros(loaded().reservedCents)} subtitle={t("sales.gift.reserved")} />
                </If>
                <If
                  when={
                    loaded().purchasePriceCents !== undefined &&
                    loaded().purchasePriceCents !== loaded().amountCents
                  }
                >
                  <Divider />
                  <Row
                    title={euros(loaded().purchasePriceCents ?? 0)}
                    subtitle={t("sales.gift.paid")}
                  />
                </If>
                <If when={loaded().eligibleServices?.length}>
                  <Divider />
                  <Row
                    title={(loaded().eligibleServices ?? []).map((s) => s.name).join(", ")}
                    subtitle={t("sales.gift.onlyFor")}
                  />
                </If>
                <Divider />
                <Row title={shortDate(loaded().createdAt)} subtitle={t("sales.gift.sold")} />
              </Card>

              <If when={loaded().dedication}>
                {(dedication) => (
                  <>
                    <SectionTitle>{t("sales.gift.dedication")}</SectionTitle>
                    <Card class="gap-1 p-4">
                      <Text class="text-base font-semibold text-foreground">
                        {t("sales.gift.for", { name: dedication().recipientName })}
                      </Text>
                      <If when={dedication().message}>
                        <Text class="text-base text-foreground">{dedication().message ?? ""}</Text>
                      </If>
                      <If when={dedication().recipientEmail}>
                        <Text class="text-sm text-muted-foreground">
                          {loaded().recipientNotifiedAt
                            ? t("sales.gift.emailSent", {
                                email: dedication().recipientEmail ?? "",
                              })
                            : t("sales.gift.emailWillSend", {
                                email: dedication().recipientEmail ?? "",
                              })}
                        </Text>
                      </If>
                    </Card>
                  </>
                )}
              </If>

              <If when={loaded().status !== "pending" && loaded().status !== "void"}>
                <SectionTitle>{t("sales.gift.code")}</SectionTitle>
                <Card class="gap-3 p-4">
                  <If when={code()}>
                    {(shown) => (
                      <View class="gap-2">
                        <Text class="text-sm text-muted-foreground">
                          {t("sales.gift.codeHelp")}
                        </Text>
                        <Text
                          testID="gift-code"
                          class="rounded-(--radius-lg) bg-muted p-3 text-center text-lg font-semibold text-foreground"
                        >
                          {groupedCode(shown())}
                        </Text>
                        <ActionButton
                          testID="gift-copy"
                          tone="secondary"
                          label={copied() ? t("sales.gift.copied") : t("sales.gift.copy")}
                          onPress={() => void copy(shown())}
                        />
                      </View>
                    )}
                  </If>
                  <ActionButton
                    testID="gift-reveal"
                    tone={code() ? "ghost" : "secondary"}
                    label={code() ? t("sales.gift.hide") : t("sales.gift.reveal")}
                    busy={revealing()}
                    onPress={() => void reveal()}
                  />
                </Card>
              </If>

              <If when={canManage() && loaded().status !== "void"}>
                <SectionTitle>{t("sales.gift.manage")}</SectionTitle>
                <Card>
                  <Row
                    testID="gift-change-expiry"
                    title={t("sales.gift.changeExpiry")}
                    onPress={() => editing.set("expiry")}
                  />
                  <If when={loaded().status !== "pending"}>
                    <Divider />
                    <Row
                      testID="gift-reissue"
                      title={t("sales.gift.reissue")}
                      subtitle={t("sales.gift.reissueHint")}
                      onPress={() => editing.set("reissue")}
                    />
                  </If>
                </Card>
              </If>

              <SectionTitle>{t("sales.gift.history")}</SectionTitle>
              <If
                when={!(history.error() && !history())}
                else={<ErrorState error={history.error()} onRetry={history.refetch} />}
              >
                <If when={history()} else={<Loading />}>
                  {(moves) => (
                    <Card>
                      <If
                        when={moves().movements.length > 0}
                        else={<Row title={t("sales.gift.noMovements")} />}
                      >
                        <Each of={moves().movements}>
                          {(move, index) => (
                            <View>
                              <If when={index() > 0}>
                                <Divider />
                              </If>
                              <Row
                                title={MOVEMENT[move().kind]()}
                                subtitle={dateTime(move().createdAt)}
                                trailing={
                                  <Text
                                    class={`text-base font-semibold ${move().amountCents < 0 ? "text-foreground" : "text-success-fg"}`}
                                  >
                                    {`${move().amountCents > 0 ? "+" : ""}${euros(move().amountCents)}`}
                                  </Text>
                                }
                              />
                            </View>
                          )}
                        </Each>
                      </If>
                    </Card>
                  )}
                </If>
              </If>
              <If when={hasMore()}>
                <ActionButton
                  class="mt-3"
                  tone="ghost"
                  label={t("sales.loadMore")}
                  busy={history.loading()}
                  onPress={() => page.set(page() + 1)}
                />
              </If>
            </Scroll>
          )}
        </If>
      </Screen>
      <If when={card()}>
        {(loaded) => (
          <>
            <FormSheet
              open={editing() === "expiry"}
              title={t("sales.gift.changeExpiry")}
              onClose={() => editing.set(null)}
            >
              <ReasonForm
                testID="gift-expiry-form"
                initialExpiry={loaded().expiresAt ? lastDay(loaded().expiresAt as string) : null}
                minimum={3}
                submitLabel={t("sales.gift.saveExpiry")}
                onClose={() => editing.set(null)}
                onSave={(reason, expiry) => saveExpiry(loaded(), expiry, reason)}
              />
            </FormSheet>
            <FormSheet
              open={editing() === "reissue"}
              title={t("sales.gift.reissue")}
              onClose={() => editing.set(null)}
            >
              <ReasonForm
                testID="gift-reissue-form"
                minimum={3}
                help={t("sales.gift.reissueHint")}
                submitLabel={t("sales.gift.reissue")}
                onClose={() => editing.set(null)}
                onSave={(reason) => reissue(loaded(), reason)}
              />
            </FormSheet>
          </>
        )}
      </If>
    </NavPage>
  );
}

/**
 * A reason, and with `initialExpiry` (a day, or null for none) a new expiry: what the gift card's
 * changes ask for. A throw keeps the sheet open and says why.
 */
function ReasonForm(props: {
  testID: string;
  minimum: number;
  submitLabel: string;
  help?: string;
  initialExpiry?: string | null;
  onClose: () => void;
  onSave: (reason: string, expiry: Expiry) => Promise<void>;
}) {
  const reason = signal("");
  const expiry = signal<Expiry>({ kind: "none" });
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function save() {
    if (busy()) return;
    const text = reason().trim();
    if (props.initialExpiry !== undefined && expiry().kind === "invalid")
      return failure.set(t("sales.expiry.invalid"));
    if (text.length < props.minimum)
      return failure.set(t("sales.reasonShort", { count: props.minimum }));
    busy.set(true);
    failure.set(null);
    try {
      await props.onSave(text, expiry());
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <If when={props.help}>
        <Text class="text-sm text-muted-foreground">{props.help ?? ""}</Text>
      </If>
      <If when={props.initialExpiry !== undefined}>
        <View class="gap-1.5">
          <Text class="text-sm font-medium text-foreground">{t("sales.gift.validity")}</Text>
          <ExpiryChooser
            testID={`${props.testID}-expiry`}
            initial={props.initialExpiry ?? null}
            onChange={expiry.set}
            disabled={busy()}
          />
        </View>
      </If>
      <Field
        testID={`${props.testID}-reason`}
        label={t("sales.reason")}
        value={reason()}
        onChange={reason.set}
        placeholder={t("sales.reasonPlaceholder")}
        maxLength={300}
        disabled={busy()}
      />
      <If when={failure()}>{(text) => <Message text={text()} />}</If>
      <FormActions
        testID={`${props.testID}-save`}
        label={props.submitLabel}
        busy={busy()}
        onSave={() => void save()}
        onCancel={props.onClose}
      />
    </View>
  );
}
