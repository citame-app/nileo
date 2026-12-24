/**
 * Passes (bonos) and memberships: the ones sold to clients, found by client or name, and the
 * catalogue of plans they are sold from. Selling one creates a receipt to charge at the till.
 */
import { ApiError } from "@sob/api-client";
import type { BenefitPlan, PassContract, PassPeriod } from "@sob/contracts";
import { computed, effect, List, resource, Scroll, signal, Text, View } from "nsh";
import { Button, Input, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  Card,
  Divider,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Pill,
  Row,
  Screen,
  Segmented,
  type PillTone,
  HeaderActions,
} from "../../ui/kit";
import { plansRevision } from "./PlanEditor";
import {
  ChoiceStrip,
  ClientPicker,
  euros,
  FIELD,
  FormActions,
  FormSheet,
  Message,
  newKey,
  SEARCH_DELAY_MS,
  shortDate,
} from "./shared";

type Kind = PassContract["kind"];
type KindFilter = "all" | Kind;

export const PASS_STATUS: Record<PassContract["status"], { label: () => string; tone: PillTone }> =
  {
    pending: { label: () => t("sales.passes.status.pending"), tone: "warning" },
    active: { label: () => t("sales.passes.status.active"), tone: "success" },
    cancelled: { label: () => t("sales.passes.status.cancelled"), tone: "neutral" },
    void: { label: () => t("sales.passes.status.void"), tone: "neutral" },
  };

export const kindLabel = (kind: Kind) =>
  kind === "package" ? t("sales.passes.package") : t("sales.passes.membership");

/** The period that counts now: the running one, else the one waiting to be paid, else the latest. */
export function currentPeriod(pass: PassContract): PassPeriod | undefined {
  return (
    pass.periods.find((p) => p.status === "active") ??
    pass.periods.find((p) => p.status === "pending") ??
    pass.periods[0]
  );
}

/** "3 de 5 sesiones" or, for an unlimited membership, its discount. */
export function usesText(pass: PassContract, period: PassPeriod | undefined): string {
  if (!period) return kindLabel(pass.kind);
  const total = period.availableUses + period.usedUses + period.heldUses;
  if (total === 0)
    return t("sales.passes.discountOnly", { percent: pass.discountBasisPoints / 100 });
  return t("sales.passes.usesLeft", { left: period.availableUses, total });
}

export function Passes() {
  const nav = useNav();
  const canSee = () => permissions()?.commerce === true;
  const canEditPlans = () => permissions()?.editCatalog === true;
  const tab = signal<"sold" | "plans">("sold");
  const typed = signal("");
  const query = signal<{ search: string; kind: KindFilter; page: number }>({
    search: "",
    kind: "all",
    page: 1,
  });
  const selling = signal(false);

  effect(() => {
    const text = typed().trim();
    const timer = setTimeout(() => {
      if (query().search !== text) query.set({ ...query(), search: text, page: 1 });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });

  let collected: PassContract[] = [];
  const list = resource(
    () => (canSee() ? { ...query() } : null),
    async (current) => {
      const result = await requireApi().passes.list(
        "admin",
        current.page,
        current.search,
        current.kind === "all" ? undefined : current.kind,
      );
      const kept =
        current.page === 1
          ? []
          : collected.filter((c) => !result.passes.some((r) => r.id === c.id));
      collected = [...kept, ...result.passes];
      return { ...result, passes: collected };
    },
  );
  const passes = computed(() => list()?.passes ?? []);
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
        testID="pass-new"
        accessibilityLabel={tab() === "plans" ? t("sales.plan.new") : t("sales.passes.sell")}
        onPress={() => (tab() === "plans" ? nav.push({ kind: "sales.plan" }) : selling.set(true))}
        disabled={tab() === "plans" && !canEditPlans()}
        class="h-11 min-w-11 items-center justify-center rounded-full px-2 active:bg-muted disabled:opacity-0"
      >
        <Text class="text-2xl font-light text-accent-text">+</Text>
      </Button>
    </HeaderActions>
  );

  return (
    <NavPage
      testID="passes"
      headerTitle={<PageTitle>{t("sales.passes.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
      headerRight={addButton()}
      header={
        <View class="flex-row items-center justify-between border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">{t("sales.passes.title")}</Text>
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
              <Segmented
                options={[
                  { value: "sold", label: t("sales.passes.sold") },
                  { value: "plans", label: t("sales.passes.catalogue") },
                ]}
                value={tab()}
                onChange={tab.set}
              />
            </View>
            <If when={tab() === "sold"} else={<PlanCatalogue />}>
              <View class="gap-2 px-4 pb-2">
                <Input
                  testID="pass-search"
                  accessibilityLabel={t("sales.passes.search")}
                  value={typed()}
                  onChange={(event) => typed.set(event.value)}
                  placeholder={t("sales.passes.search")}
                  autoCorrect={false}
                  returnKeyType="search"
                  class={FIELD}
                />
                <ChoiceStrip<KindFilter>
                  testID="pass-filter"
                  options={[
                    { value: "all", label: t("sales.passes.all") },
                    { value: "package", label: t("sales.passes.packages") },
                    { value: "membership", label: t("sales.passes.memberships") },
                  ]}
                  value={query().kind}
                  onChange={(kind) => query.set({ ...query(), kind, page: 1 })}
                />
              </View>
              <If
                when={!(list.error() && !list())}
                else={<ErrorState error={list.error()} onRetry={list.refetch} />}
              >
                <If when={list()} else={<Loading />}>
                  <List
                    testID="pass-list"
                    each={passes()}
                    keyExtractor={(pass) => pass.id}
                    estimatedItemSize={76}
                    refreshing={list.loading() && query().page === 1 && list() !== undefined}
                    onRefresh={refresh}
                    onLoadMore={loadMore}
                    style={{ flex: 1 }}
                    contentClass="px-4 pb-6"
                    separator={() => <View class="h-px bg-border" />}
                    empty={() => (
                      <If
                        when={query().search || query().kind !== "all"}
                        else={
                          <EmptyState
                            title={t("sales.passes.emptyTitle")}
                            message={t("sales.passes.emptyMessage")}
                          />
                        }
                      >
                        <EmptyState title={t("sales.passes.noResults")} />
                      </If>
                    )}
                  >
                    {(pass) => <PassRow pass={pass()} />}
                  </List>
                </If>
              </If>
            </If>
          </If>
        </If>
      </Screen>
      <FormSheet open={selling()} title={t("sales.passes.sell")} onClose={() => selling.set(false)}>
        <PassSaleForm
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

/** A sold pass in a list: whose, which, how many sessions are left. */
export function PassRow(props: { pass: PassContract; showClient?: boolean }) {
  const nav = useNav();
  const period = () => currentPeriod(props.pass);
  return (
    <Button
      testID={`pass-${props.pass.id}`}
      onPress={() => nav.push({ kind: "sales.pass", id: props.pass.id })}
      class="min-h-16 flex-row items-center gap-3 py-3 active:bg-muted"
    >
      <View class="flex-1 gap-0.5">
        <Text class="text-base font-medium text-foreground line-clamp-1">
          {props.showClient === false
            ? props.pass.name
            : (props.pass.clientName ?? props.pass.name)}
        </Text>
        <Text class="text-sm text-muted-foreground line-clamp-1">
          {props.showClient === false || !props.pass.clientName
            ? usesText(props.pass, period())
            : `${props.pass.name} · ${usesText(props.pass, period())}`}
        </Text>
        <If when={period()?.endsAt}>
          {(ends) => (
            <Text class="text-xs text-muted-foreground">
              {t("sales.passes.until", { date: shortDate(ends()) })}
            </Text>
          )}
        </If>
      </View>
      <Pill
        label={PASS_STATUS[props.pass.status].label()}
        tone={PASS_STATUS[props.pass.status].tone}
      />
    </Button>
  );
}

/**
 * The plans passes are sold from. Who may edit the catalogue sees every plan (inactive too) and
 * opens one to edit it; everyone else sees the ones on sale.
 */
function PlanCatalogue() {
  const nav = useNav();
  const manage = () => permissions()?.editCatalog === true;
  const plans = resource(
    () => ({ manage: manage(), revision: plansRevision() }),
    (source) => requireApi().passes.plans(source.manage),
  );
  return (
    <If
      when={!(plans.error() && !plans())}
      else={<ErrorState error={plans.error()} onRetry={plans.refetch} />}
    >
      <If when={plans()} else={<Loading />}>
        {(loaded) => (
          <Scroll
            class="flex-1"
            contentClass="gap-3 px-4 pb-8 pt-1"
            onRefresh={() => void plans.refetch()}
          >
            <Text class="text-sm text-muted-foreground">
              {manage() ? t("sales.plan.help") : t("sales.plan.readOnly")}
            </Text>
            <If
              when={loaded().plans.length > 0}
              else={
                <EmptyState
                  title={t("sales.plan.emptyTitle")}
                  message={manage() ? t("sales.plan.emptyMessage") : undefined}
                />
              }
            >
              <Card>
                <Each of={loaded().plans}>
                  {(plan, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        testID={`plan-${plan().id}`}
                        title={plan().name}
                        subtitle={planSummary(plan())}
                        trailing={
                          <View class="items-end gap-1">
                            <Text class="text-base font-semibold text-foreground">
                              {euros(plan().priceCents)}
                            </Text>
                            <If when={!plan().active}>
                              <Pill label={t("sales.plan.inactive")} />
                            </If>
                          </View>
                        }
                        onPress={
                          manage()
                            ? () => nav.push({ kind: "sales.plan", id: plan().id })
                            : undefined
                        }
                      />
                    </View>
                  )}
                </Each>
              </Card>
            </If>
          </Scroll>
        )}
      </If>
    </If>
  );
}

/** "Bono · 5 sesiones · 90 días" / "Cuota mensual · 4 sesiones · 10 % dto.". */
export function planSummary(plan: BenefitPlan): string {
  const parts = [kindLabel(plan.kind)];
  if (plan.includedUses > 0) parts.push(t("sales.plan.sessions", { count: plan.includedUses }));
  if (plan.kind === "membership" && plan.discountBasisPoints >= 10000)
    parts.push(t("sales.plan.unlimited"));
  else if (plan.discountBasisPoints > 0)
    parts.push(t("sales.plan.discount", { percent: plan.discountBasisPoints / 100 }));
  if (plan.kind === "membership" && plan.periodMonths)
    parts.push(t("sales.plan.every", { months: plan.periodMonths }));
  if (plan.kind === "package")
    parts.push(
      plan.validityDays
        ? t("sales.plan.days", { days: plan.validityDays })
        : t("sales.plan.noExpiry"),
    );
  return parts.join(" · ");
}

/**
 * Sell a plan to a client: pick both, then the receipt opens to charge it. The key stays while
 * an answer may have been lost, so retrying never sells twice.
 */
export function PassSaleForm(props: {
  onClose: () => void;
  onSold: (checkoutId: string) => void;
  client?: { id: string; name: string };
}) {
  const plans = resource(() => requireApi().passes.plans(false));
  const client = signal<{ id: string; name: string } | null>(props.client ?? null);
  const plan = signal<BenefitPlan | null>(null);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  let key = newKey();
  let uncertain = false;
  const onSale = computed(() => (plans()?.plans ?? []).filter((p) => p.active));

  function choose<T>(set: (value: T) => void) {
    return (value: T) => {
      set(value);
      if (!uncertain) key = newKey();
    };
  }

  async function sell() {
    if (busy()) return;
    const who = client();
    const what = plan();
    if (!who) return failure.set(t("sales.passes.clientRequired"));
    if (!what) return failure.set(t("sales.passes.planRequired"));
    busy.set(true);
    failure.set(null);
    try {
      const sold = await requireApi().passes.purchase(
        {
          planId: what.id,
          planVersion: what.version,
          clientId: who.id,
          renewalMode: "manual",
          acceptRecurring: false,
          idempotencyKey: key,
        },
        "admin",
      );
      Haptics.notification("success");
      props.onSold(sold.checkout.id);
    } catch (error) {
      Haptics.notification("error");
      uncertain = !(error instanceof ApiError) || error.status >= 500;
      failure.set(uncertain ? t("sales.uncertain") : failureText(error));
      if (error instanceof ApiError && error.status === 409) void plans.refetch();
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <ClientPicker
        testID="pass-client"
        label={t("sales.passes.client")}
        value={client()}
        onChange={choose(client.set)}
        disabled={busy() || props.client !== undefined}
      />
      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("sales.passes.plan")}</Text>
        <If
          when={!plans.error()}
          else={<ErrorState error={plans.error()} onRetry={plans.refetch} />}
        >
          <If when={plans()} else={<Loading />}>
            <If
              when={onSale().length > 0}
              else={<Text class="text-sm text-muted-foreground">{t("sales.plan.noneOnSale")}</Text>}
            >
              <Card>
                <Each of={onSale()}>
                  {(option, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        testID={`sell-plan-${option().id}`}
                        title={option().name}
                        subtitle={planSummary(option())}
                        selected={plan()?.id === option().id}
                        trailing={
                          <Text class="text-base font-semibold text-foreground">
                            {euros(option().priceCents)}
                          </Text>
                        }
                        onPress={busy() ? undefined : () => choose(plan.set)(option())}
                      />
                    </View>
                  )}
                </Each>
              </Card>
            </If>
          </If>
        </If>
      </View>
      <If when={failure()}>{(text) => <Message text={text()} />}</If>
      <Message tone="info" text={t("sales.passes.chargeAfter")} />
      <FormActions
        testID="pass-sell"
        label={
          plan()
            ? t("sales.passes.sellFor", { amount: euros(plan()?.priceCents ?? 0) })
            : t("sales.passes.sell")
        }
        busy={busy()}
        disabled={!client() || !plan()}
        onSave={() => void sell()}
        onCancel={props.onClose}
      />
    </View>
  );
}
