/**
 * One client's pass or membership: sessions left in the running period, until when, every
 * period with what it cost, and the actions that fit it: charge a pending period, renew a
 * membership for another period, or cancel it at the end of the current one.
 */
import { ApiError } from "@sob/api-client";
import type { PassContract, PassPeriod } from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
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
  type PillTone,
} from "../../ui/kit";
import { currentPeriod, kindLabel, PASS_STATUS } from "./Passes";
import {
  confirm,
  euros,
  Field,
  Figure,
  FormActions,
  FormSheet,
  Message,
  newKey,
  shortDate,
} from "./shared";

const PERIOD_STATUS: Record<PassPeriod["status"], { label: () => string; tone: PillTone }> = {
  pending: { label: () => t("sales.passes.period.pending"), tone: "warning" },
  active: { label: () => t("sales.passes.period.active"), tone: "success" },
  upcoming: { label: () => t("sales.passes.period.upcoming"), tone: "accent" },
  expired: { label: () => t("sales.passes.period.expired"), tone: "neutral" },
  void: { label: () => t("sales.passes.period.void"), tone: "neutral" },
};

export function PassDetail(props: { id: string }) {
  const nav = useNav();
  const pass = resource(
    () => props.id,
    (id) => requireApi().passes.get(id, "admin"),
  );
  const page = signal(1);
  let collected: PassPeriod[] = [];
  const periods = resource(
    () => (pass() ? { page: page(), version: pass()?.version } : null),
    async (query) => {
      const result = await requireApi().passes.periods(props.id, "admin", query.page);
      const kept =
        query.page === 1 ? [] : collected.filter((p) => !result.periods.some((r) => r.id === p.id));
      collected = [...kept, ...result.periods];
      return { ...result, periods: collected };
    },
  );
  const hasMore = computed(() => {
    const current = periods();
    return current
      ? current.pagination.page * current.pagination.pageSize < current.pagination.total
      : false;
  });
  const notice = signal<{ text: string; tone: "danger" | "success" | "warning" } | null>(null);
  const renewing = signal(false);
  const cancelling = signal(false);
  let renewKey = newKey();

  async function reload() {
    page.set(1);
    await pass.refetch();
  }

  async function renew(current: PassContract) {
    if (renewing()) return;
    const go = await confirm({
      title: t("sales.passes.renewTitle"),
      message: t("sales.passes.renewMessage", { amount: euros(current.priceCents) }),
      action: t("sales.passes.renew"),
    });
    if (!go) return;
    renewing.set(true);
    notice.set(null);
    try {
      const renewed = await requireApi().passes.renew(current.id, renewKey, "admin");
      renewKey = newKey();
      Haptics.notification("success");
      void reload();
      nav.push({ kind: "money.receipt", id: renewed.checkout.id });
    } catch (error) {
      Haptics.notification("error");
      const lost = !(error instanceof ApiError) || error.status >= 500;
      if (!lost) renewKey = newKey();
      notice.set({
        text: lost ? t("sales.uncertain") : failureText(error),
        tone: "danger",
      });
      if (failureKind(error) === "conflict") void reload();
    } finally {
      renewing.set(false);
    }
  }

  async function cancel(current: PassContract, reason: string) {
    const go = await confirm({
      title: t("sales.passes.cancelTitle"),
      message: t("sales.passes.cancelMessage"),
      action: t("sales.passes.cancel"),
      cancel: t("sales.keep"),
      destructive: true,
    });
    if (!go) return;
    try {
      await requireApi().passes.cancel(current.id, { version: current.version, reason }, "admin");
    } catch (error) {
      Haptics.notification("error");
      if (failureKind(error) === "conflict") {
        cancelling.set(false);
        notice.set({ text: failureText(error), tone: "danger" });
        await reload();
        return;
      }
      throw error;
    }
    Haptics.notification("success");
    cancelling.set(false);
    notice.set({ text: t("sales.passes.cancelled"), tone: "success" });
    await reload();
  }

  return (
    <NavPage
      testID="pass"
      headerTitle={<PageTitle>{pass()?.name ?? t("sales.passes.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
    >
      <Screen>
        <If
          when={pass()}
          else={
            <If when={pass.error()} else={<Loading />}>
              <ErrorState error={pass.error()} onRetry={pass.refetch} />
            </If>
          }
        >
          {(loaded) => {
            const period = () => currentPeriod(loaded());
            const pending = () => periods()?.periods.find((p) => p.status === "pending");
            const membership = () => loaded().kind === "membership";
            const canRenew = () =>
              membership() &&
              loaded().status === "active" &&
              !loaded().cancelAtPeriodEnd &&
              !pending();
            const canCancel = () =>
              membership() &&
              !loaded().cancelAtPeriodEnd &&
              (loaded().status === "active" || loaded().status === "pending");
            return (
              <Scroll class="flex-1" contentClass="p-4 pb-12" onRefresh={() => void reload()}>
                <View class="gap-2 pb-2">
                  <Text class="text-2xl font-semibold text-foreground">{loaded().name}</Text>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Pill
                      label={PASS_STATUS[loaded().status].label()}
                      tone={PASS_STATUS[loaded().status].tone}
                    />
                    <Text class="text-sm text-muted-foreground">{kindLabel(loaded().kind)}</Text>
                  </View>
                </View>

                <If when={notice()}>
                  {(shown) => (
                    <View class="pb-2">
                      <Message text={shown().text} tone={shown().tone} />
                    </View>
                  )}
                </If>

                <If when={pending()}>
                  {(waiting) => (
                    <View class="gap-3 pb-2">
                      <Message
                        tone="warning"
                        text={t("sales.passes.pendingHelp", {
                          amount: euros(waiting().priceCents),
                        })}
                      />
                      <ActionButton
                        testID="pass-charge"
                        label={t("sales.charge")}
                        onPress={() =>
                          nav.push({ kind: "money.receipt", id: waiting().checkoutId })
                        }
                      />
                    </View>
                  )}
                </If>

                <If when={period()}>
                  {(running) => (
                    <View class="flex-row flex-wrap gap-3 pt-2">
                      <If
                        when={running().availableUses + running().usedUses + running().heldUses > 0}
                        else={
                          <Figure
                            label={t("sales.passes.discountLabel")}
                            value={`${loaded().discountBasisPoints / 100} %`}
                          />
                        }
                      >
                        <Figure
                          testID="pass-left"
                          label={t("sales.passes.left")}
                          value={String(running().availableUses)}
                        />
                        <Figure label={t("sales.passes.used")} value={String(running().usedUses)} />
                      </If>
                    </View>
                  )}
                </If>

                <If when={(period()?.lines.length ?? 0) > 1 ? period() : null}>
                  {(split) => <LineUses period={split()} />}
                </If>

                <SectionTitle>{t("sales.passes.details")}</SectionTitle>
                <Card>
                  <Row
                    testID="pass-client"
                    title={loaded().clientName ?? t("sales.passes.client")}
                    subtitle={t("sales.passes.client")}
                    onPress={
                      permissions()?.clients
                        ? () => nav.push({ kind: "client", id: loaded().clientId })
                        : undefined
                    }
                  />
                  <Divider />
                  <Row title={euros(loaded().priceCents)} subtitle={t("sales.passes.price")} />
                  <If when={period()?.endsAt}>
                    {(ends) => (
                      <>
                        <Divider />
                        <Row
                          title={shortDate(ends())}
                          subtitle={
                            membership() && !loaded().cancelAtPeriodEnd
                              ? t("sales.passes.renewsOn")
                              : t("sales.passes.validUntil")
                          }
                        />
                      </>
                    )}
                  </If>
                  <If when={period()?.heldUses}>
                    <Divider />
                    <Row
                      title={String(period()?.heldUses ?? 0)}
                      subtitle={t("sales.passes.held")}
                    />
                  </If>
                  <If when={membership()}>
                    <Divider />
                    <Row
                      title={
                        loaded().cancelAtPeriodEnd
                          ? t("sales.passes.endsAtPeriodEnd")
                          : loaded().renewalMode === "automatic"
                            ? t("sales.passes.autoRenew")
                            : t("sales.passes.manualRenew")
                      }
                      subtitle={t("sales.passes.renewal")}
                    />
                  </If>
                  <Divider />
                  <Row title={shortDate(loaded().createdAt)} subtitle={t("sales.passes.soldOn")} />
                </Card>

                <If when={canRenew() || canCancel()}>
                  <SectionTitle>{t("sales.passes.manage")}</SectionTitle>
                  <Card>
                    <If when={canRenew()}>
                      <Row
                        testID="pass-renew"
                        title={t("sales.passes.renew")}
                        subtitle={t("sales.passes.renewHint")}
                        onPress={renewing() ? undefined : () => void renew(loaded())}
                        trailing={renewing() ? <Loading /> : undefined}
                      />
                    </If>
                    <If when={canRenew() && canCancel()}>
                      <Divider />
                    </If>
                    <If when={canCancel()}>
                      <Row
                        testID="pass-cancel"
                        title={t("sales.passes.cancel")}
                        subtitle={t("sales.passes.cancelHint")}
                        destructive
                        onPress={() => cancelling.set(true)}
                      />
                    </If>
                  </Card>
                </If>

                <SectionTitle>{t("sales.passes.periods")}</SectionTitle>
                <If
                  when={!(periods.error() && !periods())}
                  else={<ErrorState error={periods.error()} onRetry={periods.refetch} />}
                >
                  <If when={periods()} else={<Loading />}>
                    {(list) => (
                      <Card>
                        <If
                          when={list().periods.length > 0}
                          else={<Row title={t("sales.passes.noPeriods")} />}
                        >
                          <Each of={list().periods}>
                            {(item, index) => (
                              <View>
                                <If when={index() > 0}>
                                  <Divider />
                                </If>
                                <Row
                                  title={
                                    item().startsAt && item().endsAt
                                      ? `${shortDate(item().startsAt as string)} – ${shortDate(item().endsAt as string)}`
                                      : t("sales.passes.periodN", { n: item().index + 1 })
                                  }
                                  subtitle={`${euros(item().priceCents)} · ${t("sales.passes.usesSummary", { used: item().usedUses, left: item().availableUses })}`}
                                  trailing={
                                    <Pill
                                      label={PERIOD_STATUS[item().status].label()}
                                      tone={PERIOD_STATUS[item().status].tone}
                                    />
                                  }
                                  onPress={() =>
                                    nav.push({ kind: "money.receipt", id: item().checkoutId })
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
                    busy={periods.loading()}
                    onPress={() => page.set(page() + 1)}
                  />
                </If>
              </Scroll>
            );
          }}
        </If>
      </Screen>
      <If when={pass()}>
        {(loaded) => (
          <FormSheet
            open={cancelling()}
            title={t("sales.passes.cancel")}
            onClose={() => cancelling.set(false)}
          >
            <CancelForm
              onClose={() => cancelling.set(false)}
              onSave={(reason) => cancel(loaded(), reason)}
            />
          </FormSheet>
        )}
      </If>
    </NavPage>
  );
}

/** What is left of each service in a package sold with visits per service. */
function LineUses(props: { period: PassPeriod }) {
  const services = resource(() => requireApi().admin.services.list());
  const names = (ids: string[]) => {
    const known = services()?.services ?? [];
    const found = ids.map((id) => known.find((s) => s.id === id)?.name).filter(Boolean);
    return found.length === ids.length ? found.join(", ") : t("sales.passes.lineServices");
  };
  return (
    <>
      <SectionTitle>{t("sales.passes.byService")}</SectionTitle>
      <Card>
        <Each of={props.period.lines}>
          {(line, index) => (
            <View>
              <If when={index() > 0}>
                <Divider />
              </If>
              <Row
                testID={`pass-line-${index()}`}
                title={names(line().serviceIds)}
                subtitle={t("sales.passes.usesLeft", {
                  left: line().availableUses,
                  total: line().uses,
                })}
              />
            </View>
          )}
        </Each>
      </Card>
    </>
  );
}

function CancelForm(props: { onClose: () => void; onSave: (reason: string) => Promise<void> }) {
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  async function save() {
    if (busy()) return;
    const text = reason().trim();
    if (text.length < 3) return failure.set(t("sales.reasonShort", { count: 3 }));
    busy.set(true);
    failure.set(null);
    try {
      await props.onSave(text);
    } catch (error) {
      failure.set(failureText(error));
    } finally {
      busy.set(false);
    }
  }
  return (
    <View class="gap-4">
      <Text class="text-sm text-muted-foreground">{t("sales.passes.cancelHint")}</Text>
      <Field
        testID="pass-cancel-reason"
        label={t("sales.reason")}
        value={reason()}
        onChange={reason.set}
        placeholder={t("sales.reasonPlaceholder")}
        maxLength={300}
        disabled={busy()}
      />
      <If when={failure()}>{(text) => <Message text={text()} />}</If>
      <FormActions
        testID="pass-cancel-save"
        label={t("sales.passes.cancel")}
        busy={busy()}
        onSave={() => void save()}
        onCancel={props.onClose}
      />
    </View>
  );
}
