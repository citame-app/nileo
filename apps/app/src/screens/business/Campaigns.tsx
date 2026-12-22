/**
 * Marketing campaigns: the list, and one campaign with its message, who it goes to and how its
 * deliveries went. A draft can be sent from here after reviewing its audience (the API binds the
 * send to the audience shown); a scheduled or running one can be cancelled. Writing a campaign
 * (its email layout, audience and automations) stays on the web.
 */
import type { Campaign } from "@sob/contracts";
import { computed, effect, List, resource, Scroll, signal, Text, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  Divider,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  Pill,
  type PillTone,
  Row,
  SectionTitle,
  Segmented,
} from "../../ui/kit";
import { confirm, formatCount, HBars, Notice, Page, SearchField } from "./parts";

type Status = Campaign["status"];
type Filter = "all" | "draft" | "active" | "completed";

const STATUS: Record<Status, { label: () => string; tone: PillTone }> = {
  draft: { label: () => t("business.campaigns.status.draft"), tone: "neutral" },
  scheduled: { label: () => t("business.campaigns.status.scheduled"), tone: "accent" },
  active: { label: () => t("business.campaigns.status.active"), tone: "success" },
  completed: { label: () => t("business.campaigns.status.completed"), tone: "success" },
  cancelled: { label: () => t("business.campaigns.status.cancelled"), tone: "warning" },
};

const channelLabel = (channel: Campaign["channel"]) =>
  channel === "email"
    ? t("business.campaigns.channel.email")
    : channel === "sms"
      ? t("business.campaigns.channel.sms")
      : t("business.campaigns.channel.optimized");

const triggerLabel = (campaign: Campaign) => {
  switch (campaign.trigger) {
    case "manual":
      return t("business.campaigns.trigger.manual");
    case "first_visit":
      return t("business.campaigns.trigger.firstVisit");
    case "inactive":
      return t("business.campaigns.trigger.inactive");
    case "birthday":
      return t("business.campaigns.trigger.birthday");
    case "annual":
      return t("business.campaigns.trigger.annual");
  }
};

const SEARCH_DELAY_MS = 300;

export function Campaigns() {
  const nav = useNav();
  const canSee = () => permissions()?.editCatalog === true;
  const typed = signal("");
  const query = signal({ search: "", status: "all" as Filter, page: 1 });

  effect(() => {
    const search = typed().trim();
    const timer = setTimeout(() => {
      if (untracked(query).search !== search) query.set({ ...untracked(query), search, page: 1 });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });

  let collected: Campaign[] = [];
  const list = resource(
    () => (canSee() ? query() : null),
    async (current) => {
      const result = await requireApi().marketing.list({
        page: current.page,
        pageSize: 20,
        ...(current.search ? { search: current.search } : {}),
        ...(current.status === "all" ? {} : { status: current.status }),
      });
      collected = current.page === 1 ? result.campaigns : [...collected, ...result.campaigns];
      return { ...result, campaigns: collected };
    },
  );
  const hasMore = computed(() => {
    const current = list();
    return current
      ? current.pagination.page * current.pagination.pageSize < current.pagination.total
      : false;
  });

  function reload() {
    if (untracked(query).page === 1) void list.refetch();
    else query.set({ ...untracked(query), page: 1 });
  }

  return (
    <Page testID="business-campaigns" title={t("business.campaigns.title")}>
      <If
        when={canSee()}
        else={
          <If when={permissions()} else={<Loading />}>
            <EmptyState
              title={t("business.noAccessTitle")}
              message={t("business.marketing.noAccess")}
            />
          </If>
        }
      >
        <View class="gap-3 px-4 pt-3">
          <SearchField
            testID="campaign-search"
            value={typed()}
            onChange={typed.set}
            placeholder={t("business.campaigns.search")}
          />
          <Segmented<Filter>
            options={[
              { value: "all", label: t("business.campaigns.all") },
              { value: "draft", label: t("business.campaigns.status.draft") },
              { value: "active", label: t("business.campaigns.status.active") },
              { value: "completed", label: t("business.campaigns.sent") },
            ]}
            value={query().status}
            onChange={(status) => query.set({ ...untracked(query), status, page: 1 })}
          />
        </View>
        <If
          when={!(list.error() && !list())}
          else={<ErrorState error={list.error()} onRetry={reload} />}
        >
          <If when={list()} else={<Loading />}>
            <List
              testID="campaigns-list"
              each={list()?.campaigns ?? []}
              keyExtractor={(campaign) => campaign.id}
              estimatedItemSize={76}
              refreshing={list.loading() && query().page === 1 && list() !== undefined}
              onRefresh={reload}
              onLoadMore={() => {
                if (hasMore() && !list.loading())
                  query.set({ ...untracked(query), page: untracked(query).page + 1 });
              }}
              style={{ flex: 1 }}
              contentClass="p-4 pb-12"
              separator={() => <Divider />}
              empty={() => (
                <EmptyState
                  title={t("business.campaigns.emptyTitle")}
                  message={t("business.campaigns.createOnWeb")}
                />
              )}
              footer={() => (
                <If when={(list()?.campaigns.length ?? 0) > 0}>
                  <Text class="px-1 pt-4 text-xs text-muted-foreground">
                    {t("business.campaigns.createOnWeb")}
                  </Text>
                </If>
              )}
            >
              {(campaign) => (
                <Row
                  testID={`campaign-${campaign().id}`}
                  title={campaign().name}
                  subtitle={`${channelLabel(campaign().channel)} · ${triggerLabel(campaign())} · ${t(
                    "business.campaigns.sentCount",
                    { count: formatCount(campaign().counts.sent, displayLocale()) },
                  )}`}
                  trailing={
                    <Pill
                      label={STATUS[campaign().status].label()}
                      tone={STATUS[campaign().status].tone}
                    />
                  }
                  onPress={() => nav.push({ kind: "business.campaign", id: campaign().id })}
                />
              )}
            </List>
          </If>
        </If>
      </If>
    </Page>
  );
}

type Review = {
  eligible: number;
  email: number;
  sms: number;
  excluded: number;
  hash: string;
  version: number;
};

export function CampaignDetail(props: { id: string }) {
  const canSee = () => permissions()?.editCatalog === true;
  const campaign = resource(
    () => (canSee() ? props.id : null),
    (id) => requireApi().marketing.get(id),
  );
  const capabilities = resource(
    () => (canSee() ? true : null),
    () =>
      requireApi()
        .marketing.capabilities()
        .catch(() => null),
  );
  const deliveries = resource(
    () => (campaign() && campaign()?.status !== "draft" ? props.id : null),
    (id) => requireApi().marketing.deliveries(id, { page: 1, pageSize: 20 }),
  );
  const busy = signal<"preview" | "send" | "cancel" | null>(null);
  const review = signal<Review | null>(null);
  const notice = signal<{ text: string; tone: "danger" | "success" | "info" } | null>(null);
  const locale = () => displayLocale();

  const canSend = () => {
    const caps = capabilities();
    const current = campaign();
    if (!caps || !current) return false;
    if (!caps.worker) return false;
    if (current.channel === "email") return caps.email;
    if (current.channel === "sms") return caps.sms;
    return caps.email || caps.sms;
  };

  function reload() {
    void campaign.refetch();
    void deliveries.refetch();
  }

  function failed(error: unknown) {
    Haptics.notification("error");
    review.set(null);
    notice.set({ tone: "danger", text: failureText(error) });
    if (failureKind(error) === "conflict") reload();
  }

  async function startSend(current: Campaign) {
    if (busy()) return;
    busy.set("preview");
    notice.set(null);
    try {
      const preview = await requireApi().marketing.preview(current.id);
      review.set({
        eligible: preview.eligible,
        email: preview.email,
        sms: preview.sms,
        excluded: preview.excluded,
        hash: preview.audienceHash,
        version: preview.version,
      });
    } catch (error) {
      failed(error);
    } finally {
      busy.set(null);
    }
  }

  async function send(current: Campaign, reviewed: Review) {
    if (busy()) return;
    if (reviewed.eligible === 0 && current.trigger === "manual") {
      notice.set({ tone: "danger", text: t("business.campaigns.nobody") });
      return;
    }
    const ok = await confirm({
      title: t("business.campaigns.sendTitle"),
      message:
        current.trigger === "manual"
          ? t("business.campaigns.sendMessage", {
              count: formatCount(reviewed.eligible, locale()),
              name: current.name,
            })
          : t("business.campaigns.activateMessage", { name: current.name }),
      action:
        current.trigger === "manual"
          ? t("business.campaigns.send")
          : t("business.campaigns.activate"),
    });
    if (!ok) return;
    busy.set("send");
    try {
      await requireApi().marketing.queue(current.id, {
        version: reviewed.version,
        audienceHash: reviewed.hash,
        scheduledFor: null,
      });
      Haptics.notification("success");
      review.set(null);
      notice.set({ tone: "success", text: t("business.campaigns.queued") });
      reload();
    } catch (error) {
      failed(error);
    } finally {
      busy.set(null);
    }
  }

  async function cancel(current: Campaign) {
    if (busy()) return;
    const ok = await confirm({
      title: t("business.campaigns.cancelTitle"),
      message: t("business.campaigns.cancelMessage", { name: current.name }),
      action: t("business.campaigns.cancel"),
      cancel: t("business.campaigns.keep"),
      destructive: true,
    });
    if (!ok) return;
    busy.set("cancel");
    notice.set(null);
    try {
      await requireApi().marketing.cancel(current.id, current.version);
      Haptics.notification("success");
      notice.set({ tone: "success", text: t("business.campaigns.cancelled") });
      reload();
    } catch (error) {
      failed(error);
    } finally {
      busy.set(null);
    }
  }

  return (
    <Page testID="business-campaign" title={campaign()?.name ?? t("business.campaigns.title")}>
      <If
        when={campaign()}
        else={
          <If when={campaign.error()} else={<Loading />}>
            <ErrorState error={campaign.error()} onRetry={reload} />
          </If>
        }
      >
        {(current) => (
          <Scroll class="flex-1" contentClass="gap-3 p-4 pb-12">
            <View class="flex-row flex-wrap items-center gap-2">
              <Pill label={STATUS[current().status].label()} tone={STATUS[current().status].tone} />
              <Pill label={channelLabel(current().channel)} />
              <Pill label={triggerLabel(current())} />
            </View>
            <If when={notice()}>
              {(shown) => (
                <Notice testID="campaign-notice" tone={shown().tone} text={shown().text} />
              )}
            </If>
            <If when={current().scheduledFor}>
              <Text class="text-sm text-muted-foreground">
                {t("business.campaigns.scheduledFor", {
                  date: formatDateTime(current().scheduledFor ?? "", locale(), timeZone()),
                })}
              </Text>
            </If>

            <SectionTitle>{t("business.campaigns.results")}</SectionTitle>
            <Card>
              <HBars
                testID="campaign-counts"
                rows={(
                  [
                    ["sent", current().counts.sent],
                    ["pending", current().counts.pending + current().counts.processing],
                    ["skipped", current().counts.skipped],
                    ["failed", current().counts.failed + current().counts.unknown],
                    ["cancelled", current().counts.cancelled],
                  ] as const
                ).map(([key, value]) => ({
                  key,
                  label: t(`business.campaigns.counts.${key}`),
                  value,
                  display: formatCount(value, locale()),
                }))}
              />
            </Card>

            <SectionTitle>{t("business.campaigns.message")}</SectionTitle>
            <Card class="gap-2 p-4">
              <If when={current().subject}>
                <Text class="text-base font-semibold text-foreground">{current().subject}</Text>
              </If>
              <If when={current().channel !== "sms" && current().emailBody}>
                <Text class="text-sm text-foreground line-clamp-6">{current().emailBody}</Text>
              </If>
              <If when={current().channel !== "email" && current().smsBody}>
                <View class="gap-1 rounded-(--radius-lg) bg-muted p-3">
                  <Text class="text-xs font-semibold text-muted-foreground">SMS</Text>
                  <Text class="text-sm text-foreground">{current().smsBody}</Text>
                </View>
              </If>
            </Card>

            <If when={current().status === "draft"}>
              <If
                when={canSend()}
                else={
                  <If
                    when={capabilities.loading()}
                    else={<Notice tone="info" text={t("business.campaigns.notConfigured")} />}
                  >
                    <Loading />
                  </If>
                }
              >
                <If
                  when={review()}
                  else={
                    <ActionButton
                      testID="campaign-review"
                      label={t("business.campaigns.reviewAudience")}
                      busy={busy() === "preview"}
                      onPress={() => void startSend(current())}
                    />
                  }
                >
                  {(reviewed) => (
                    <Card class="gap-3 p-4">
                      <Text
                        testID="campaign-audience"
                        class="text-base font-semibold text-foreground"
                      >
                        {t("business.campaigns.audience", {
                          count: formatCount(reviewed().eligible, locale()),
                        })}
                      </Text>
                      <Text class="text-sm text-muted-foreground">
                        {t("business.campaigns.audienceDetail", {
                          email: formatCount(reviewed().email, locale()),
                          sms: formatCount(reviewed().sms, locale()),
                          excluded: formatCount(reviewed().excluded, locale()),
                        })}
                      </Text>
                      <ActionButton
                        testID="campaign-send"
                        label={
                          current().trigger === "manual"
                            ? t("business.campaigns.send")
                            : t("business.campaigns.activate")
                        }
                        busy={busy() === "send"}
                        onPress={() => void send(current(), reviewed())}
                      />
                      <ActionButton
                        tone="ghost"
                        label={t("common.cancel")}
                        disabled={busy() !== null}
                        onPress={() => review.set(null)}
                      />
                    </Card>
                  )}
                </If>
              </If>
            </If>
            <If when={current().status === "scheduled" || current().status === "active"}>
              <ActionButton
                testID="campaign-cancel"
                tone="danger"
                label={t("business.campaigns.cancel")}
                busy={busy() === "cancel"}
                onPress={() => void cancel(current())}
              />
            </If>

            <If when={current().status !== "draft"}>
              <SectionTitle>{t("business.campaigns.deliveries")}</SectionTitle>
              <Card>
                <If
                  when={deliveries()}
                  else={
                    <If when={deliveries.error()} else={<Loading />}>
                      <ErrorState
                        error={deliveries.error()}
                        onRetry={() => void deliveries.refetch()}
                      />
                    </If>
                  }
                >
                  {(loaded) => (
                    <If
                      when={loaded().deliveries.length}
                      else={<Row title={t("business.campaigns.noDeliveries")} />}
                    >
                      <Each of={loaded().deliveries}>
                        {(delivery, index) => (
                          <View>
                            <If when={index() > 0}>
                              <Divider />
                            </If>
                            <Row
                              title={delivery().clientName}
                              subtitle={[
                                delivery().channel === "email" ? "Email" : "SMS",
                                delivery().sentAt
                                  ? formatDateTime(delivery().sentAt ?? "", locale(), timeZone())
                                  : null,
                                delivery().reason,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                              trailing={
                                <Pill
                                  label={t(`business.campaigns.delivery.${delivery().status}`)}
                                  tone={
                                    delivery().status === "sent"
                                      ? "success"
                                      : delivery().status === "failed" ||
                                          delivery().status === "unknown"
                                        ? "danger"
                                        : "neutral"
                                  }
                                />
                              }
                            />
                          </View>
                        )}
                      </Each>
                    </If>
                  )}
                </If>
              </Card>
            </If>
            <Text class="px-1 pt-2 text-xs text-muted-foreground">
              {t("business.campaigns.editOnWeb")}
            </Text>
          </Scroll>
        )}
      </If>
    </Page>
  );
}
