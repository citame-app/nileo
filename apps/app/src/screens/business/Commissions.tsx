/**
 * Commissions: each professional's rates, what they earned and were paid, and recording a payout.
 * The API keeps the ledger (`/admin/accounting/staff/:id/…`); a payout is money leaving the
 * centre, so it is confirmed first and carries one idempotency key per attempt.
 */
import type { CommissionPolicy, CommissionStatement as Statement } from "@sob/contracts";
import { List, resource, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime, formatMoney, sentenceCase } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Avatar,
  Card,
  Divider,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  Row,
  SectionTitle,
  HeaderActions,
} from "../../ui/kit";
import {
  confirm,
  Field,
  FormMessage,
  FormSheet,
  formatPercent,
  HeaderButton,
  idempotencyKey,
  Kpi,
  KpiGrid,
  Notice,
  Page,
  SheetActions,
  useSave,
} from "./parts";
import { parseBasisPoints, parseCents } from "./period";

export function Commissions() {
  const nav = useNav();
  const canSee = () => permissions()?.commerce === true && permissions()?.financialReports === true;
  const staff = resource(
    () => (canSee() ? true : null),
    (_, { signal: abort }) => requireApi().staff(true, abort),
  );
  return (
    <Page testID="business-commissions" title={t("business.commissions.title")}>
      <If
        when={canSee()}
        else={
          <If when={permissions()} else={<Loading />}>
            <EmptyState
              title={t("business.noAccessTitle")}
              message={t("business.commissions.noAccess")}
            />
          </If>
        }
      >
        <If
          when={!(staff.error() && !staff())}
          else={<ErrorState error={staff.error()} onRetry={() => void staff.refetch()} />}
        >
          <If when={staff()} else={<Loading />}>
            <List
              testID="commission-staff"
              each={staff()?.staff ?? []}
              keyExtractor={(member) => member.id}
              estimatedItemSize={64}
              refreshing={staff.loading() && staff() !== undefined}
              onRefresh={() => void staff.refetch()}
              style={{ flex: 1 }}
              contentClass="px-4 pb-8"
              separator={() => <View class="ml-14 h-px bg-border" />}
              header={() => (
                <Text class="py-3 text-sm text-muted-foreground">
                  {t("business.commissions.intro")}
                </Text>
              )}
              empty={() => <EmptyState title={t("business.commissions.noStaff")} />}
            >
              {(member) => (
                <Row
                  testID={`commission-${member().id}`}
                  leading={<Avatar name={member().displayName} />}
                  title={member().displayName}
                  onPress={() =>
                    nav.push({
                      kind: "business.commission",
                      staffId: member().id,
                      name: member().displayName,
                    })
                  }
                />
              )}
            </List>
          </If>
        </If>
      </If>
    </Page>
  );
}

export function CommissionStatement(props: { staffId: string; name: string }) {
  const canManage = () => permissions()?.manageCommissions === true;
  const statement = resource(
    () => props.staffId,
    (id) => requireApi().accounting.statement(id),
  );
  const policy = resource(
    () => props.staffId,
    (id) => requireApi().accounting.policy(id),
  );
  const editingRates = signal(false);
  const paying = signal(false);
  const notice = signal<{ text: string; tone: "danger" | "success" } | null>(null);
  const money = (cents: number) => formatMoney(cents, "EUR", displayLocale());

  function reload() {
    void statement.refetch();
    void policy.refetch();
  }

  return (
    <Page
      testID="business-commission"
      title={props.name}
      headerRight={
        <HeaderActions when={canManage() && policy()}>
          <HeaderButton
            testID="commission-edit-rates"
            label={t("business.commissions.editRates")}
            onPress={() => editingRates.set(true)}
          />
        </HeaderActions>
      }
    >
      <If
        when={statement()}
        else={
          <If when={statement.error()} else={<Loading />}>
            <ErrorState error={statement.error()} onRetry={reload} />
          </If>
        }
      >
        {(loaded) => (
          <Scroll class="flex-1" contentClass="gap-3 p-4 pb-12">
            <If when={notice()}>
              {(current) => <Notice tone={current().tone} text={current().text} />}
            </If>
            <KpiGrid>
              <Kpi
                testID="commission-earned"
                label={t("business.commissions.earned")}
                value={money(loaded().earnedCents)}
              />
              <Kpi
                testID="commission-paid"
                label={t("business.commissions.paid")}
                value={money(loaded().paidCents)}
              />
            </KpiGrid>
            <Kpi
              testID="commission-outstanding"
              label={t("business.commissions.outstanding")}
              value={money(loaded().outstandingCents)}
            />
            <If when={policy()}>
              {(rates) => (
                <Text class="px-1 text-sm text-muted-foreground">
                  {t("business.commissions.rates", {
                    services: formatPercent(
                      effectiveRate(rates(), "serviceBasisPoints") / 10000,
                      displayLocale(),
                    ),
                    products: formatPercent(
                      effectiveRate(rates(), "productBasisPoints") / 10000,
                      displayLocale(),
                    ),
                  })}
                </Text>
              )}
            </If>
            <If when={canManage() && loaded().outstandingCents > 0}>
              <ActionButton
                testID="commission-pay"
                label={t("business.commissions.recordPayout")}
                onPress={() => {
                  notice.set(null);
                  paying.set(true);
                }}
              />
            </If>

            <SectionTitle>{t("business.commissions.accruals")}</SectionTitle>
            <Card>
              <If
                when={loaded().accruals.length}
                else={<Row title={t("business.commissions.noAccruals")} />}
              >
                <Each of={loaded().accruals}>
                  {(accrual, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        title={accrual().description}
                        subtitle={`${sentenceCase(formatDateTime(accrual().createdAt, displayLocale(), timeZone()))} · ${formatPercent(accrual().rateBasisPoints / 10000, displayLocale())} · ${money(accrual().basisCents)}`}
                        trailing={
                          <Text class="text-base font-semibold text-foreground">
                            {money(accrual().adjustedCents)}
                          </Text>
                        }
                      />
                    </View>
                  )}
                </Each>
              </If>
            </Card>
            <If when={loaded().pagination.total > loaded().accruals.length}>
              <Text class="px-1 text-xs text-muted-foreground">
                {t("business.commissions.moreOnWeb", {
                  shown: String(loaded().accruals.length),
                  total: String(loaded().pagination.total),
                })}
              </Text>
            </If>

            <SectionTitle>{t("business.commissions.payouts")}</SectionTitle>
            <Card>
              <If
                when={loaded().payouts.length}
                else={<Row title={t("business.commissions.noPayouts")} />}
              >
                <Each of={loaded().payouts}>
                  {(payout, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        title={payout().reference}
                        subtitle={sentenceCase(
                          formatDateTime(payout().createdAt, displayLocale(), timeZone()),
                        )}
                        trailing={
                          <Text class="text-base font-semibold text-foreground">
                            {money(payout().amountCents)}
                          </Text>
                        }
                      />
                    </View>
                  )}
                </Each>
              </If>
            </Card>
            <PayoutSheet
              open={paying()}
              name={props.name}
              statement={loaded()}
              staffId={props.staffId}
              onClose={() => paying.set(false)}
              onDone={(amount) => {
                paying.set(false);
                notice.set({
                  tone: "success",
                  text: t("business.commissions.paidDone", { amount: money(amount) }),
                });
                reload();
              }}
            />
          </Scroll>
        )}
      </If>
      <If when={policy()}>
        {(rates) => (
          <RatesSheet
            open={editingRates()}
            staffId={props.staffId}
            policy={rates()}
            version={rates().version}
            onClose={() => editingRates.set(false)}
            onConflict={(text) => {
              editingRates.set(false);
              notice.set({ tone: "danger", text });
              reload();
            }}
            onDone={() => {
              editingRates.set(false);
              notice.set({ tone: "success", text: t("business.commissions.ratesSaved") });
              void policy.refetch();
            }}
          />
        )}
      </If>
    </Page>
  );
}

function PayoutSheet(props: {
  open: boolean;
  name: string;
  staffId: string;
  statement: Statement;
  onClose: () => void;
  onDone: (amountCents: number) => void;
}) {
  return (
    <FormSheet
      open={props.open}
      title={t("business.commissions.recordPayout")}
      onClose={props.onClose}
    >
      <If when={props.open}>
        <PayoutForm {...props} />
      </If>
    </FormSheet>
  );
}

function PayoutForm(props: {
  name: string;
  staffId: string;
  statement: Statement;
  onClose: () => void;
  onDone: (amountCents: number) => void;
}) {
  const amount = signal(
    (Math.max(0, props.statement.outstandingCents) / 100).toFixed(2).replace(".", ","),
  );
  const reference = signal("");
  // One key per opening: a retry after a lost answer records the payout once.
  const key = idempotencyKey();
  const save = useSave(failureText);

  async function submit() {
    await save.run(async () => {
      const cents = parseCents(amount());
      if (cents === null || cents <= 0) throw new FormMessage(t("business.money.invalid"));
      if (cents > props.statement.outstandingCents)
        throw new FormMessage(t("business.commissions.overOutstanding"));
      const ref = reference().trim();
      if (ref.length < 8) throw new FormMessage(t("business.commissions.referenceShort"));
      const ok = await confirm({
        title: t("business.commissions.confirmTitle"),
        message: t("business.commissions.confirmMessage", {
          amount: formatMoney(cents, "EUR", displayLocale()),
          name: props.name,
        }),
        action: t("business.commissions.confirmAction"),
      });
      if (!ok) return false;
      await requireApi().accounting.payout(props.staffId, {
        amountCents: cents,
        reference: ref,
        idempotencyKey: key,
      });
      props.onDone(cents);
      return true;
    });
  }

  return (
    <View class="gap-4">
      <Field
        testID="payout-amount"
        label={t("business.commissions.amount")}
        value={amount()}
        onChange={amount.set}
        keyboardType="decimal-pad"
        hint={t("business.commissions.outstandingHint", {
          amount: formatMoney(props.statement.outstandingCents, "EUR", displayLocale()),
        })}
      />
      <Field
        testID="payout-reference"
        label={t("business.commissions.reference")}
        value={reference()}
        onChange={reference.set}
        placeholder={t("business.commissions.referencePlaceholder")}
        maxLength={300}
      />
      <SheetActions
        testID="payout-save"
        saveLabel={t("business.commissions.recordPayout")}
        busy={save.busy()}
        failure={save.failure()}
        onSave={() => void submit()}
        onCancel={props.onClose}
      />
    </View>
  );
}

/** Sale kinds with their own rate, in the order the form shows them. */
const RATE_KEYS = [
  "serviceBasisPoints",
  "productBasisPoints",
  "giftCardBasisPoints",
  "packageBasisPoints",
  "membershipBasisPoints",
] as const;
type RateKey = (typeof RATE_KEYS)[number];
const RATE_LABELS: Record<RateKey, () => string> = {
  serviceBasisPoints: () => t("business.commissions.serviceRate"),
  productBasisPoints: () => t("business.commissions.productRate"),
  giftCardBasisPoints: () => t("business.commissions.giftCardRate"),
  packageBasisPoints: () => t("business.commissions.packageRate"),
  membershipBasisPoints: () => t("business.commissions.membershipRate"),
};

/** The person's own rate, else the team's (empty own rates follow the team default). */
function effectiveRate(policy: CommissionPolicy, key: RateKey): number {
  return policy[key] ?? policy.effective?.[key] ?? 0;
}

function RatesSheet(props: {
  open: boolean;
  staffId: string;
  policy: CommissionPolicy;
  version: number | null;
  onClose: () => void;
  onConflict: (text: string) => void;
  onDone: () => void;
}) {
  return (
    <FormSheet
      open={props.open}
      title={t("business.commissions.editRates")}
      onClose={props.onClose}
    >
      <If when={props.open}>
        <RatesForm {...props} />
      </If>
    </FormSheet>
  );
}

function RatesForm(props: {
  staffId: string;
  policy: CommissionPolicy;
  version: number | null;
  onClose: () => void;
  onConflict: (text: string) => void;
  onDone: () => void;
}) {
  const show = (points: number | null | undefined) =>
    points === null || points === undefined ? "" : String(points / 100).replace(".", ",");
  const typed = signal<Record<RateKey, string>>(
    Object.fromEntries(RATE_KEYS.map((key) => [key, show(props.policy[key])])) as Record<
      RateKey,
      string
    >,
  );
  const save = useSave(failureText);

  async function submit() {
    await save.run(async () => {
      // Empty follows the team default.
      const rates = Object.fromEntries(
        RATE_KEYS.map((key) => [key, typed()[key].trim() ? parseBasisPoints(typed()[key]) : null]),
      ) as Record<RateKey, number | null>;
      if (RATE_KEYS.some((key) => typed()[key].trim() && rates[key] === null))
        throw new FormMessage(t("business.commissions.rateInvalid"));
      try {
        await requireApi().accounting.setPolicy(props.staffId, {
          ...rates,
          version: props.version,
        });
      } catch (error) {
        if (failureKind(error) === "conflict") {
          Haptics.notification("error");
          props.onConflict(failureText(error));
          return false;
        }
        throw error;
      }
      props.onDone();
      return true;
    });
  }

  return (
    <View class="gap-4">
      <Text class="text-sm text-muted-foreground">{t("business.commissions.teamDefaultHelp")}</Text>
      <Each of={[...RATE_KEYS]}>
        {(key) => (
          <Field
            testID={`rate-${key()}`}
            label={RATE_LABELS[key()]()}
            value={typed()[key()]}
            onChange={(value) => typed.set({ ...typed(), [key()]: value })}
            placeholder={t("business.commissions.teamDefault", {
              rate: show(props.policy.effective?.[key()] ?? 0) || "0",
            })}
            keyboardType="decimal-pad"
          />
        )}
      </Each>
      <SheetActions
        testID="rates-save"
        saveLabel={t("business.save")}
        busy={save.busy()}
        failure={save.failure()}
        onSave={() => void submit()}
        onCancel={props.onClose}
      />
    </View>
  );
}
