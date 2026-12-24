/**
 * Payouts of the online payment provider, read only. Stripe lists its transfers to the bank and
 * the payments, refunds and fees each one settles. Redsys and Addon Payments settle through the
 * bank: the salon reconciles their settlement file by hand on the web.
 */
import type { ProviderPayout, ProviderPayouts } from "@sob/contracts";
import { resource, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime, formatDay, formatMoney } from "../../format";
import {
  ActionButton,
  Card,
  Divider,
  EmptyState,
  ErrorState,
  Loading,
  Pill,
  type PillTone,
  Row,
  Screen,
  SectionTitle,
} from "../../ui/kit";
import { Banner, MoneyPage, TotalRow } from "./parts";

const STATUSES = ["paid", "pending", "in_transit", "canceled", "failed"] as const;
const TYPES = [
  "charge",
  "payment",
  "refund",
  "payment_refund",
  "payout",
  "stripe_fee",
  "adjustment",
] as const;

/** A provider status as the salon reads it; unknown ones show as they come. */
export function payoutStatusLabel(status: string): string {
  const known = STATUSES.find((value) => value === status);
  return known ? t(`money.payouts.status.${known}`) : status;
}

export function payoutStatusTone(status: string): PillTone {
  switch (status) {
    case "paid":
      return "success";
    case "pending":
    case "in_transit":
      return "warning";
    case "canceled":
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

function typeLabel(type: string): string {
  const known = TYPES.find((value) => value === type);
  return known ? t(`money.payouts.type.${known}`) : type;
}

/** The provider's name in the manual reconciliation note. */
export const manualProviderName = (provider: ProviderPayouts["provider"]) =>
  provider === "addon" ? "Addon Payments" : "Redsys";

export function Payouts() {
  const allowed = () => permissions()?.financialReports === true;
  const after = signal<string | undefined>(undefined);
  const data = resource(
    () => (allowed() ? { after: after() } : null),
    (query) => requireApi().commerce.payouts(query.after),
  );

  return (
    <MoneyPage testID="money-payouts" title={t("money.payouts.title")}>
      <Screen>
        <If when={allowed()} else={<EmptyState title={t("money.payouts.forbidden")} />}>
          <If
            when={data()}
            else={
              <If when={data.error()} else={<Loading />}>
                <ErrorState error={data.error()} onRetry={data.refetch} />
              </If>
            }
          >
            {(result) => (
              <Scroll class="flex-1" contentClass="p-4 pb-12">
                <Text class="px-1 pb-2 text-sm text-muted-foreground">
                  {t("money.payouts.lead")}
                </Text>
                <If when={result().mode === "none"}>
                  <EmptyState title={t("money.payouts.none")} />
                </If>
                <If when={result().mode === "manual"}>
                  <Banner
                    tone="info"
                    text={t("money.payouts.manual", {
                      provider: manualProviderName(result().provider),
                    })}
                  />
                </If>
                <If when={result().mode === "provider"}>
                  <ProviderList
                    data={result()}
                    first={after() === undefined}
                    onFirst={() => after.set(undefined)}
                    onMore={(cursor) => after.set(cursor)}
                  />
                </If>
              </Scroll>
            )}
          </If>
        </If>
      </Screen>
    </MoneyPage>
  );
}

function ProviderList(props: {
  data: ProviderPayouts;
  first: boolean;
  onFirst: () => void;
  onMore: (cursor: string) => void;
}) {
  const money = (cents: number) => formatMoney(cents, "EUR", displayLocale());
  return (
    <View>
      <If when={props.data.balance}>
        {(balance) => (
          <Card class="py-2">
            <TotalRow
              label={t("money.payouts.available")}
              value={money(balance().availableCents)}
            />
            <TotalRow label={t("money.payouts.pending")} value={money(balance().pendingCents)} />
          </Card>
        )}
      </If>
      <SectionTitle>{t("money.payouts.list")}</SectionTitle>
      <If
        when={props.data.payouts.length > 0}
        else={<EmptyState title={t("money.payouts.empty")} />}
      >
        <Card>
          <Each of={props.data.payouts}>
            {(payout, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <PayoutRow payout={payout()} />
              </View>
            )}
          </Each>
        </Card>
      </If>
      <View class="flex-row gap-3 pt-3">
        <If when={!props.first}>
          <ActionButton
            class="flex-1"
            tone="ghost"
            label={t("money.payouts.first")}
            onPress={props.onFirst}
          />
        </If>
        <If when={props.data.nextCursor}>
          {(cursor) => (
            <ActionButton
              testID="money-payouts-more"
              class="flex-1"
              tone="secondary"
              label={t("money.payouts.more")}
              onPress={() => props.onMore(cursor())}
            />
          )}
        </If>
      </View>
    </View>
  );
}

function PayoutRow(props: { payout: ProviderPayout }) {
  const open = signal(false);
  const details = resource(
    () => (open() ? props.payout.id : null),
    (id) => requireApi().commerce.payoutTransactions(id),
  );
  const money = (cents: number) => formatMoney(cents, props.payout.currency, displayLocale());
  const when = () =>
    props.payout.arrivalDate
      ? t("money.payouts.arrival", { date: formatDay(props.payout.arrivalDate, displayLocale()) })
      : formatDateTime(props.payout.createdAt, displayLocale(), timeZone());

  return (
    <View testID={`money-payout-${props.payout.id}`}>
      <Row
        title={money(props.payout.amountCents)}
        subtitle={when()}
        trailing={
          <Pill
            label={payoutStatusLabel(props.payout.status)}
            tone={payoutStatusTone(props.payout.status)}
          />
        }
        onPress={() => open.set(!open())}
      />
      <If when={open()}>
        <View class="px-4 pb-3">
          <If
            when={details()}
            else={
              <If when={details.error()} else={<Loading />}>
                <ErrorState error={details.error()} onRetry={details.refetch} />
              </If>
            }
          >
            {(list) => (
              <View class="gap-2 rounded-(--radius-lg) bg-muted p-3">
                <If
                  when={list().transactions.length > 0}
                  else={
                    <Text class="text-sm text-muted-foreground">
                      {t("money.payouts.noMovements")}
                    </Text>
                  }
                >
                  <Each of={list().transactions}>
                    {(movement) => (
                      <View class="gap-0.5">
                        <View class="flex-row items-baseline justify-between gap-2">
                          <Text class="flex-1 text-sm text-foreground">
                            {[typeLabel(movement().type), movement().order ?? ""]
                              .filter(Boolean)
                              .join(" · ")}
                          </Text>
                          <Text class="text-sm font-semibold text-foreground">
                            {money(movement().netCents)}
                          </Text>
                        </View>
                        <Text class="text-xs text-muted-foreground">
                          {t("money.payouts.movementDetail", {
                            amount: money(movement().amountCents),
                            fee: money(movement().feeCents),
                          })}
                          {movement().paymentId || movement().type === "payout"
                            ? ""
                            : ` · ${t("money.payouts.unmatched")}`}
                        </Text>
                      </View>
                    )}
                  </Each>
                </If>
              </View>
            )}
          </If>
        </View>
      </If>
    </View>
  );
}
