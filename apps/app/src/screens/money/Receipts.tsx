/**
 * The day's receipts (with what came in and went out) and the day's appointments still to be
 * charged. Staff without "all sales" see their own; the API applies the same rule.
 */
import type { Checkout, CheckoutListQuery } from "@sob/contracts";
import { computed, List, resource, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { dayRange, formatTime } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  Divider,
  EmptyState,
  ErrorState,
  Loading,
  Pill,
  Row,
  Screen,
  SectionTitle,
  Segmented,
} from "../../ui/kit";
import { salonToday } from "../booking/parts";
import { CancellationFees } from "./Fees";
import { euros, onMoneyChanged } from "./money";
import { DayNav, MoneyPage } from "./parts";
import { receiptStatusLabel, receiptStatusTone } from "./Receipt";

const PAGE_SIZE = 25;

type Filter = "all" | "open";

interface Query {
  date: string;
  filter: Filter;
  page: number;
}

/** "Manicura, Esmalte +1" */
function linesSummary(receipt: Checkout): string {
  const names = receipt.lines.map((line) => line.description);
  if (names.length === 0) return t("money.receipts.noLines");
  return names.length > 2
    ? `${names.slice(0, 2).join(", ")} +${names.length - 2}`
    : names.join(", ");
}

export function Receipts() {
  const nav = useNav();
  const query = signal<Query>({ date: salonToday(), filter: "all", page: 1 });

  let collected: Checkout[] = [];
  const listing = resource(query, async (current, { signal: abort }) => {
    const range = dayRange(current.date, timeZone());
    const request: Partial<CheckoutListQuery> = {
      from: range.from,
      to: range.to,
      page: current.page,
      pageSize: PAGE_SIZE,
      groupBy: "day",
      ...(current.filter === "open" ? { status: "open" as const } : {}),
    };
    const result = await requireApi().commerce.list(request, abort);
    const kept =
      current.page === 1
        ? []
        : collected.filter((c) => !result.checkouts.some((r) => r.id === c.id));
    collected = [...kept, ...result.checkouts];
    return { ...result, checkouts: collected };
  });
  onMoneyChanged(() => refresh());

  const receipts = computed(() => listing()?.checkouts ?? []);
  const totals = computed(() => {
    const rows = listing()?.groupTotals?.rows ?? [];
    return rows.find((row) => row.period === query().date) ?? rows[0] ?? null;
  });
  const hasMore = computed(() => {
    const current = listing();
    return current ? current.page * current.pageSize < current.total : false;
  });

  function refresh() {
    if (query().page === 1) void listing.refetch();
    else query.set({ ...query(), page: 1 });
  }

  function loadMore() {
    if (!hasMore() || listing.loading()) return;
    query.set({ ...query(), page: query().page + 1 });
  }

  const header = (
    <View class="gap-3 px-4 pb-3 pt-3">
      <DayNav
        testID="money-receipts-day"
        value={query().date}
        onChange={(date) => query.set({ ...query(), date, page: 1 })}
      />
      <Segmented<Filter>
        options={[
          { value: "all", label: t("money.receipts.all") },
          { value: "open", label: t("money.receipts.open") },
        ]}
        value={query().filter}
        onChange={(filter) => query.set({ ...query(), filter, page: 1 })}
      />
      <If when={totals()}>
        {(day) => (
          <Card class="flex-row">
            <View class="flex-1 gap-0.5 p-3">
              <Text class="text-xs text-muted-foreground">{t("money.receipts.collected")}</Text>
              <Text testID="money-day-collected" class="text-lg font-semibold text-foreground">
                {euros(day().paidCents)}
              </Text>
            </View>
            <View class="flex-1 gap-0.5 p-3">
              <Text class="text-xs text-muted-foreground">{t("money.receipts.refunded")}</Text>
              <Text class="text-lg font-semibold text-foreground">
                {euros(day().refundedCents)}
              </Text>
            </View>
            <View class="flex-1 gap-0.5 p-3">
              <Text class="text-xs text-muted-foreground">{t("money.receipts.count")}</Text>
              <Text class="text-lg font-semibold text-foreground">{String(day().receipts)}</Text>
            </View>
          </Card>
        )}
      </If>
    </View>
  );

  return (
    <MoneyPage testID="money-receipts" title={t("money.receipts.title")}>
      <Screen>
        {header}
        <If
          when={!(listing.error() && !listing())}
          else={<ErrorState error={listing.error()} onRetry={listing.refetch} />}
        >
          <If when={listing()} else={<Loading />}>
            <List
              testID="money-receipts-list"
              each={receipts()}
              keyExtractor={(receipt) => receipt.id}
              estimatedItemSize={72}
              refreshing={listing.loading() && query().page === 1 && listing() !== undefined}
              onRefresh={refresh}
              onLoadMore={loadMore}
              style={{ flex: 1 }}
              contentClass="px-4 pb-6"
              separator={() => <View class="h-px bg-border" />}
              empty={() => (
                <EmptyState
                  title={
                    query().filter === "open"
                      ? t("money.receipts.emptyOpenTitle")
                      : t("money.receipts.emptyTitle")
                  }
                  message={t("money.receipts.emptyMessage")}
                />
              )}
              footer={() => (
                <If when={hasMore()}>
                  <View class="items-center py-4">
                    <Text class="text-sm text-muted-foreground">{t("common.loading")}</Text>
                  </View>
                </If>
              )}
            >
              {(receipt) => (
                <Button
                  testID={`money-receipt-${receipt().id}`}
                  onPress={() => nav.push({ kind: "money.receipt", id: receipt().id })}
                  class="min-h-16 flex-row items-center gap-3 py-3 active:bg-muted"
                >
                  <Text class="w-12 text-sm text-muted-foreground">
                    {formatTime(receipt().createdAt, displayLocale(), timeZone())}
                  </Text>
                  <View class="flex-1 gap-1">
                    <Text class="text-base text-foreground line-clamp-1">
                      {linesSummary(receipt())}
                    </Text>
                    <Pill
                      label={receiptStatusLabel(receipt().status)}
                      tone={receiptStatusTone(receipt().status)}
                    />
                  </View>
                  <View class="items-end gap-0.5">
                    <Text class="text-base font-semibold text-foreground">
                      {euros(receipt().totalCents)}
                    </Text>
                    <If when={receipt().status === "open" && receipt().balanceCents > 0}>
                      <Text class="text-sm text-warning-fg">
                        {t("money.receipts.due", { amount: euros(receipt().balanceCents) })}
                      </Text>
                    </If>
                  </View>
                </Button>
              )}
            </List>
          </If>
        </If>
      </Screen>
    </MoneyPage>
  );
}

/** The day's appointments with something still to charge, and those the web must review first. */
export function Unpaid() {
  const nav = useNav();
  const date = signal(salonToday());
  const unpaid = resource(date, (day, { signal: abort }) =>
    requireApi().commerce.unpaid(dayRange(day, timeZone()), abort),
  );
  onMoneyChanged(() => unpaid.refetch());

  return (
    <MoneyPage testID="money-unpaid" title={t("money.unpaid.title")}>
      <Screen>
        <View class="px-4 pb-1 pt-3">
          <DayNav testID="money-unpaid-day" value={date()} onChange={(day) => date.set(day)} />
        </View>
        <If
          when={unpaid()}
          else={
            <If when={unpaid.error()} else={<Loading />}>
              <ErrorState error={unpaid.error()} onRetry={unpaid.refetch} />
            </If>
          }
        >
          {(result) => (
            <List
              testID="money-unpaid-list"
              each={result().appointments}
              keyExtractor={(item) => item.id}
              estimatedItemSize={72}
              refreshing={unpaid.loading()}
              onRefresh={() => void unpaid.refetch()}
              style={{ flex: 1 }}
              contentClass="px-4 pb-6"
              separator={() => <View class="h-px bg-border" />}
              empty={() => (
                <EmptyState
                  title={t("money.unpaid.emptyTitle")}
                  message={t("money.unpaid.emptyMessage")}
                />
              )}
              footer={() => (
                <View>
                  <CancellationFees />
                  <If when={result().billingReview?.length}>
                    <SectionTitle>{t("money.unpaid.review")}</SectionTitle>
                    <Card>
                      <Each of={result().billingReview ?? []}>
                        {(item, index) => (
                          <View>
                            <If when={index() > 0}>
                              <Divider />
                            </If>
                            <Row
                              title={`${formatTime(item().startsAt, displayLocale(), timeZone())} · ${item().clientName}`}
                              subtitle={t("money.unpaid.reviewHint")}
                            />
                          </View>
                        )}
                      </Each>
                    </Card>
                  </If>
                </View>
              )}
            >
              {(item) => (
                <Button
                  testID={`money-unpaid-${item().id}`}
                  disabled={item().receiptRestricted === true}
                  onPress={() => nav.push({ kind: "money.checkout", appointmentId: item().id })}
                  class="min-h-16 flex-row items-center gap-3 py-3 active:bg-muted disabled:opacity-60"
                >
                  <Text class="w-12 text-sm text-muted-foreground">
                    {formatTime(item().startsAt, displayLocale(), timeZone())}
                  </Text>
                  <View class="flex-1 gap-0.5">
                    <Text class="text-base text-foreground line-clamp-1">{item().clientName}</Text>
                    <Text class="text-sm text-muted-foreground line-clamp-1">
                      {item().receiptRestricted
                        ? t("money.unpaid.restricted")
                        : item().serviceNames.join(", ")}
                    </Text>
                  </View>
                  <Text class="text-base font-semibold text-foreground">
                    {item().receiptBalance?.balanceCents != null
                      ? euros(item().receiptBalance?.balanceCents ?? 0)
                      : item().receiptBalance
                        ? t("money.unpaid.inProgress")
                        : euros(item().services.reduce((sum, s) => sum + s.priceCents, 0))}
                  </Text>
                </Button>
              )}
            </List>
          )}
        </If>
        <View class="px-4 pb-4">
          <ActionButton
            testID="money-unpaid-new-sale"
            tone="secondary"
            label={t("money.sale.title")}
            onPress={() => nav.push({ kind: "money.sale" })}
          />
        </View>
      </Screen>
    </MoneyPage>
  );
}
