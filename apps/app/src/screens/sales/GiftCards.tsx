/**
 * The salon's gift cards: find one by its label or code (a whole code also shows its balance),
 * filter by status, and sell a new one. A sold card stays pending until its receipt is charged.
 */
import { ApiError } from "@sob/api-client";
import {
  type GiftCard,
  type GiftCardPurchaseInput,
  type GiftDedication,
  giftCardCodeSchema,
} from "@sob/contracts";
import { computed, effect, List, resource, signal, Text, View } from "nsh";
import { Button, Input, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Pill,
  Screen,
  type PillTone,
  HeaderActions,
} from "../../ui/kit";
import {
  ChoiceStrip,
  ClientPicker,
  type Expiry,
  ExpiryChooser,
  endOfDay,
  euros,
  FIELD,
  Field,
  FormActions,
  FormSheet,
  Message,
  newKey,
  parseCents,
  SEARCH_DELAY_MS,
  shortDate,
} from "./shared";

type Status = GiftCard["status"];
type Filter = "all" | Status;

export const GIFT_STATUS: Record<Status, { label: () => string; tone: PillTone }> = {
  pending: { label: () => t("sales.gift.status.pending"), tone: "warning" },
  active: { label: () => t("sales.gift.status.active"), tone: "success" },
  void: { label: () => t("sales.gift.status.void"), tone: "neutral" },
  expired: { label: () => t("sales.gift.status.expired"), tone: "danger" },
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function GiftCards() {
  const nav = useNav();
  const canSee = () => permissions()?.commerce === true;
  const typed = signal("");
  const query = signal<{ search: string; code: string | null; status: Filter; page: number }>({
    search: "",
    code: null,
    status: "all",
    page: 1,
  });
  const selling = signal(false);

  // A whole code is never sent as a search: its last four characters find the card.
  effect(() => {
    const text = typed().trim();
    const timer = setTimeout(() => {
      const code = giftCardCodeSchema.safeParse(text);
      const search = code.success ? code.data.slice(-4) : text;
      const whole = code.success ? code.data : null;
      if (query().search !== search || query().code !== whole)
        query.set({ ...query(), search, code: whole, page: 1 });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });

  let collected: GiftCard[] = [];
  const list = resource(
    () => (canSee() ? { ...query() } : null),
    async (current) => {
      const result = await requireApi().giftCards.list(
        "admin",
        current.page,
        current.search,
        current.status === "all" ? undefined : current.status,
      );
      const kept =
        current.page === 1 ? [] : collected.filter((c) => !result.cards.some((r) => r.id === c.id));
      collected = [...kept, ...result.cards];
      return { ...result, cards: collected };
    },
  );
  const balance = resource(
    () => query().code,
    (code) => requireApi().giftCards.check(code, "admin"),
  );
  const cards = computed(() => list()?.cards ?? []);
  const hasMore = computed(() => {
    const current = list();
    return current
      ? current.pagination.page * current.pagination.pageSize < current.pagination.total
      : false;
  });

  function refresh() {
    if (query().page === 1) void list.refetch();
    else query.set({ ...query(), page: 1 });
  }
  function loadMore() {
    if (!hasMore() || list.loading()) return;
    query.set({ ...query(), page: query().page + 1 });
  }

  const addButton = () => (
    <HeaderActions when={canSee()}>
      <Button
        testID="gift-new"
        accessibilityLabel={t("sales.gift.new")}
        onPress={() => selling.set(true)}
        class="h-11 min-w-11 items-center justify-center rounded-full px-2 active:bg-muted"
      >
        <Text class="text-2xl font-light text-accent-text">+</Text>
      </Button>
    </HeaderActions>
  );

  return (
    <NavPage
      testID="gift-cards"
      headerTitle={<PageTitle>{t("sales.gift.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
      headerRight={addButton()}
      header={
        <View class="flex-row items-center justify-between border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">{t("sales.gift.title")}</Text>
          {addButton()}
        </View>
      }
    >
      <Screen>
        <If when={permissions()} else={<Loading />}>
          <If
            when={canSee()}
            else={<EmptyState title={t("sales.noAccess")} message={t("sales.noAccessMessage")} />}
          >
            <View class="gap-2 px-4 pb-2 pt-3">
              <Input
                testID="gift-search"
                accessibilityLabel={t("sales.gift.search")}
                value={typed()}
                onChange={(event) => typed.set(event.value)}
                placeholder={t("sales.gift.search")}
                autoCapitalize="characters"
                autoCorrect={false}
                returnKeyType="search"
                class={FIELD}
              />
              <ChoiceStrip<Filter>
                testID="gift-filter"
                options={[
                  { value: "all", label: t("sales.gift.all") },
                  { value: "active", label: GIFT_STATUS.active.label() },
                  { value: "pending", label: GIFT_STATUS.pending.label() },
                  { value: "expired", label: GIFT_STATUS.expired.label() },
                  { value: "void", label: GIFT_STATUS.void.label() },
                ]}
                value={query().status}
                onChange={(status) => query.set({ ...query(), status, page: 1 })}
              />
              <If when={query().code}>
                <If
                  when={balance()}
                  else={
                    <If when={balance.error()} else={<Loading />}>
                      <Message
                        text={
                          balance.error() instanceof ApiError &&
                          (balance.error() as ApiError).status === 404
                            ? t("sales.gift.codeUnknown")
                            : failureText(balance.error())
                        }
                      />
                    </If>
                  }
                >
                  {(found) => (
                    <View
                      testID="gift-balance"
                      class="gap-1 rounded-(--radius-lg) border border-border bg-card p-3"
                    >
                      <Text class="text-sm text-muted-foreground">
                        {t("sales.gift.codeBalance", { last4: found().codeLast4 })}
                      </Text>
                      <Text class="text-2xl font-semibold text-foreground">
                        {euros(found().availableCents)}
                      </Text>
                      <Text class="text-sm text-muted-foreground">
                        {GIFT_STATUS[found().status].label()}
                        {found().expiresAt
                          ? ` · ${t("sales.gift.validUntil", { date: shortDate(found().expiresAt as string) })}`
                          : ""}
                      </Text>
                    </View>
                  )}
                </If>
              </If>
            </View>
            <If
              when={!(list.error() && !list())}
              else={<ErrorState error={list.error()} onRetry={list.refetch} />}
            >
              <If when={list()} else={<Loading />}>
                <List
                  testID="gift-list"
                  each={cards()}
                  keyExtractor={(card) => card.id}
                  estimatedItemSize={76}
                  refreshing={list.loading() && query().page === 1 && list() !== undefined}
                  onRefresh={refresh}
                  onLoadMore={loadMore}
                  style={{ flex: 1 }}
                  contentClass="px-4 pb-6"
                  separator={() => <View class="h-px bg-border" />}
                  empty={() => (
                    <If
                      when={query().search || query().status !== "all"}
                      else={
                        <EmptyState
                          title={t("sales.gift.emptyTitle")}
                          message={t("sales.gift.emptyMessage")}
                        />
                      }
                    >
                      <EmptyState title={t("sales.gift.noResults")} />
                    </If>
                  )}
                >
                  {(card) => (
                    <Button
                      testID={`gift-${card().id}`}
                      onPress={() => nav.push({ kind: "sales.giftCard", id: card().id })}
                      class="min-h-16 flex-row items-center gap-3 py-3 active:bg-muted"
                    >
                      <View class="flex-1 gap-0.5">
                        <Text class="text-base font-medium text-foreground line-clamp-1">
                          {card().label || t("sales.gift.untitled")}
                        </Text>
                        <Text class="text-sm text-muted-foreground line-clamp-1">
                          {`•••• ${card().codeLast4} · ${t("sales.gift.ofValue", { amount: euros(card().amountCents) })}`}
                        </Text>
                      </View>
                      <View class="items-end gap-1">
                        <Text class="text-base font-semibold text-foreground">
                          {euros(card().availableCents)}
                        </Text>
                        <Pill
                          label={GIFT_STATUS[card().status].label()}
                          tone={GIFT_STATUS[card().status].tone}
                        />
                      </View>
                    </Button>
                  )}
                </List>
              </If>
            </If>
          </If>
        </If>
      </Screen>
      <FormSheet open={selling()} title={t("sales.gift.new")} onClose={() => selling.set(false)}>
        <GiftSaleForm
          onClose={() => selling.set(false)}
          onSold={(checkoutId) => {
            selling.set(false);
            refresh();
            nav.push({ kind: "money.receipt", id: checkoutId });
          }}
        />
      </FormSheet>
    </NavPage>
  );
}

/** What the sale form checks before sending; the request body when it is fine. */
export function giftSaleRequest(values: {
  amount: string;
  price: string;
  label: string;
  buyer: { id: string; name: string } | null;
  expiry: Expiry;
  recipient: string;
  message: string;
  email: string;
  key: string;
}): { error: string } | { request: GiftCardPurchaseInput } {
  const amountCents = parseCents(values.amount);
  if (!amountCents || amountCents <= 0) return { error: t("sales.gift.amountInvalid") };
  const price = values.price.trim() ? parseCents(values.price) : undefined;
  if (price === null || price === 0) return { error: t("sales.gift.priceInvalid") };
  if (values.expiry.kind === "invalid") return { error: t("sales.expiry.invalid") };
  const recipient = values.recipient.trim();
  const message = values.message.trim();
  const email = values.email.trim();
  if (!recipient && (message || email)) return { error: t("sales.gift.recipientRequired") };
  if (email && !EMAIL.test(email)) return { error: t("sales.gift.emailInvalid") };
  const dedication: GiftDedication | undefined = recipient
    ? {
        recipientName: recipient,
        ...(message ? { message } : {}),
        ...(email ? { recipientEmail: email } : {}),
      }
    : undefined;
  return {
    request: {
      amountCents,
      ...(price !== undefined ? { purchasePriceCents: price } : {}),
      label: values.label.trim() || t("sales.gift.untitled"),
      ...(values.buyer ? { buyerClientId: values.buyer.id } : {}),
      ...(dedication ? { dedication } : {}),
      expiresAt: values.expiry.kind === "day" ? endOfDay(values.expiry.date) : null,
      idempotencyKey: values.key,
    },
  };
}

function GiftSaleForm(props: { onClose: () => void; onSold: (checkoutId: string) => void }) {
  const amount = signal("");
  const price = signal("");
  const label = signal("");
  const buyer = signal<{ id: string; name: string } | null>(null);
  const expiry = signal<Expiry>({ kind: "none" });
  const recipient = signal("");
  const message = signal("");
  const email = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  // One key per sale: a retry after a lost answer is the same sale; a change makes a new one.
  let key = newKey();
  let uncertain = false;
  const edit =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      if (!uncertain) key = newKey();
    };

  async function sell() {
    if (busy()) return;
    const checked = giftSaleRequest({
      amount: amount(),
      price: price(),
      label: label(),
      buyer: buyer(),
      expiry: expiry(),
      recipient: recipient(),
      message: message(),
      email: email(),
      key,
    });
    if ("error" in checked) {
      failure.set(checked.error);
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    try {
      const sold = await requireApi().giftCards.purchase(checked.request, "admin");
      Haptics.notification("success");
      props.onSold(sold.checkout.id);
    } catch (error) {
      Haptics.notification("error");
      // Without an answer (offline, a server error) the sale may have gone through: the same
      // key retries it safely, so it is kept until the form changes after a clear refusal.
      uncertain = !(error instanceof ApiError) || error.status >= 500;
      failure.set(uncertain ? t("sales.uncertain") : failureText(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <Field
        testID="gift-amount"
        label={t("sales.gift.amount")}
        value={amount()}
        onChange={edit(amount.set)}
        placeholder="50,00"
        keyboardType="decimal-pad"
        maxLength={12}
        disabled={busy()}
      />
      <Field
        testID="gift-price"
        label={t("sales.gift.price")}
        hint={t("sales.gift.priceHint")}
        value={price()}
        onChange={edit(price.set)}
        placeholder={t("sales.optional")}
        keyboardType="decimal-pad"
        maxLength={12}
        disabled={busy()}
      />
      <Field
        testID="gift-label"
        label={t("sales.gift.label")}
        value={label()}
        onChange={edit(label.set)}
        placeholder={t("sales.gift.labelPlaceholder")}
        maxLength={120}
        disabled={busy()}
      />
      <ClientPicker
        testID="gift-buyer"
        label={t("sales.gift.buyer")}
        optional
        value={buyer()}
        onChange={edit(buyer.set)}
        disabled={busy()}
      />
      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("sales.gift.validity")}</Text>
        <ExpiryChooser
          testID="gift-expiry"
          initial={null}
          onChange={edit(expiry.set)}
          disabled={busy()}
        />
      </View>
      <Text class="pt-2 text-base font-semibold text-foreground">{t("sales.gift.dedication")}</Text>
      <Field
        testID="gift-recipient"
        label={t("sales.gift.recipient")}
        value={recipient()}
        onChange={edit(recipient.set)}
        placeholder={t("sales.optional")}
        autoCapitalize="words"
        maxLength={80}
        disabled={busy()}
      />
      <Field
        testID="gift-message"
        label={t("sales.gift.message")}
        value={message()}
        onChange={edit(message.set)}
        placeholder={t("sales.optional")}
        multiline
        maxLength={300}
        disabled={busy()}
      />
      <Field
        testID="gift-email"
        label={t("sales.gift.email")}
        hint={t("sales.gift.emailHint")}
        value={email()}
        onChange={edit(email.set)}
        placeholder={t("sales.optional")}
        keyboardType="email-address"
        autoCapitalize="none"
        maxLength={254}
        disabled={busy()}
      />
      <If when={failure()}>{(text) => <Message text={text()} />}</If>
      <Message tone="info" text={t("sales.gift.chargeAfter")} />
      <FormActions
        testID="gift-sell"
        label={t("sales.gift.sell")}
        busy={busy()}
        onSave={() => void sell()}
        onCancel={props.onClose}
      />
    </View>
  );
}
