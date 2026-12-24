/**
 * The salon's waitlist desk: who waits for which services and when, and what to do with each
 * request. When a slot frees up the API offers it to the request; here the team books that offer
 * for the client, declines it (the request waits again) or cancels the request. A booking at
 * another time is a new booking for the client.
 */
import { ApiError } from "@sob/api-client";
import type { WaitlistEntry } from "@sob/contracts";
import { computed, List, resource, signal, Text, View } from "nsh";
import { AlertDialog, Button, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime, formatMoney, formatTime } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Pill,
  Screen,
  Segmented,
  type PillTone,
} from "../../ui/kit";

type Filter = "active" | "all";
type State = WaitlistEntry["state"];
type Action = "accept" | "decline" | "cancel";

const STATE: Record<State, { label: () => string; tone: PillTone }> = {
  waiting: { label: () => t("waitlist.waiting"), tone: "accent" },
  offered: { label: () => t("waitlist.offered"), tone: "warning" },
  booked: { label: () => t("waitlist.booked"), tone: "success" },
  cancelled: { label: () => t("waitlist.cancelled"), tone: "neutral" },
  expired: { label: () => t("waitlist.expired"), tone: "neutral" },
  unavailable: { label: () => t("waitlist.unavailable"), tone: "danger" },
};

const PAGE_SIZE = 20;

/** "10 dic" for the calendar date `2026-12-10`. */
function shortDate(date: string, locale: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/** When the client wants it: "10 dic – 20 dic · 10:00–14:00". */
function wanted(entry: WaitlistEntry, locale: string): string {
  const dates =
    entry.fromDate === entry.toDate
      ? shortDate(entry.fromDate, locale)
      : t("waitlist.dateRange", {
          from: shortDate(entry.fromDate, locale),
          to: shortDate(entry.toDate, locale),
        });
  return t("waitlist.wanted", { dates, from: entry.fromTime, to: entry.toTime });
}

const idempotencyKey = () =>
  `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export function Waitlist() {
  const nav = useNav();
  const filter = signal<Filter>("active");
  const page = signal(1);
  const pending = signal<{ id: string; action: Action } | null>(null);
  const failure = signal<{ id: string; text: string } | null>(null);
  const now = signal(Date.now());

  let collected: WaitlistEntry[] = [];
  const list = resource(
    () => ({ filter: filter(), page: page() }),
    async (query, { signal: abort }) => {
      const result = await requireApi().waitlist.list(
        "admin",
        {
          page: query.page,
          pageSize: PAGE_SIZE,
          ...(query.filter === "active" ? { active: "true" as const } : {}),
        },
        abort,
      );
      now.set(Date.now());
      const kept =
        query.page === 1 ? [] : collected.filter((e) => !result.entries.some((r) => r.id === e.id));
      collected = [...kept, ...result.entries];
      return { ...result, entries: collected };
    },
  );
  const entries = computed(() => list()?.entries ?? []);
  const hasMore = computed(() => {
    const current = list();
    return current ? current.page * current.pageSize < current.total : false;
  });

  async function reload() {
    page.set(1);
    await list.refetch();
  }

  async function confirm(
    title: string,
    description: string,
    actionLabel: string,
    cancelLabel: string,
    destructive: boolean,
  ) {
    const { action } = await AlertDialog.show({
      title,
      description,
      actions: [
        { id: "back", label: cancelLabel, role: "cancel" },
        { id: "go", label: actionLabel, role: destructive ? "destructive" : "default" },
      ],
    });
    return action === "go";
  }

  async function run(entry: WaitlistEntry, action: Action, call: () => Promise<unknown>) {
    pending.set({ id: entry.id, action });
    failure.set(null);
    try {
      await call();
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      failure.set({ id: entry.id, text: actionFailure(error) });
    } finally {
      pending.set(null);
      // A stale version or a taken slot: show the waitlist as it is now.
      void reload();
    }
  }

  async function accept(entry: WaitlistEntry) {
    const offer = entry.offer;
    if (!offer) return;
    const client = entry.clientName ?? t("waitlist.client");
    const when = formatDateTime(offer.startsAt, displayLocale(), timeZone());
    const price = formatMoney(offer.priceCents, offer.currency, displayLocale());
    let waiver: string | undefined;
    if (offer.policy.enabled) {
      // The client did not pay a deposit here: the team books it only with a reason, as on the web.
      const { action, value } = await AlertDialog.show({
        title: t("waitlist.acceptTitle"),
        description: t("waitlist.waiverMessage", { client, when, price }),
        input: { placeholder: t("waitlist.waiverPlaceholder"), required: true },
        actions: [
          { id: "back", label: t("waitlist.back"), role: "cancel" },
          { id: "go", label: t("waitlist.accept"), role: "default" },
        ],
      });
      if (action !== "go") return;
      waiver = value?.trim() ?? "";
      if (waiver.length < 8) {
        failure.set({ id: entry.id, text: t("waitlist.waiverTooShort") });
        return;
      }
    } else if (
      !(await confirm(
        t("waitlist.acceptTitle"),
        t("waitlist.acceptMessage", {
          client,
          when,
          staff: offer.staffName ? t("waitlist.withStaff", { staff: offer.staffName }) : "",
          price,
        }),
        t("waitlist.accept"),
        t("waitlist.back"),
        false,
      ))
    )
      return;
    await run(entry, "accept", () =>
      requireApi().waitlist.accept("admin", entry.id, {
        version: entry.version,
        offerId: offer.id,
        expectedTotalCents: offer.priceCents,
        idempotencyKey: idempotencyKey(),
        ...(waiver ? { protectionWaiverReason: waiver } : {}),
      }),
    );
  }

  async function decline(entry: WaitlistEntry) {
    const offer = entry.offer;
    if (!offer) return;
    const ok = await confirm(
      t("waitlist.declineTitle"),
      t("waitlist.declineMessage", { client: entry.clientName ?? t("waitlist.client") }),
      t("waitlist.decline"),
      t("waitlist.back"),
      true,
    );
    if (!ok) return;
    await run(entry, "decline", () =>
      requireApi().waitlist.decline("admin", entry.id, {
        version: entry.version,
        offerId: offer.id,
        requeue: true,
      }),
    );
  }

  async function cancel(entry: WaitlistEntry) {
    const ok = await confirm(
      t("waitlist.cancelTitle"),
      t("waitlist.cancelMessage", { client: entry.clientName ?? t("waitlist.client") }),
      t("waitlist.cancel"),
      t("waitlist.keep"),
      true,
    );
    if (!ok) return;
    await run(entry, "cancel", () =>
      requireApi().waitlist.cancel("admin", entry.id, entry.version),
    );
  }

  /** A slot that asks for a deposit is booked without one only by who may waive it. */
  const canAccept = (entry: WaitlistEntry) =>
    Boolean(permissions()?.editCalendar) &&
    (!entry.offer?.policy.enabled || Boolean(permissions()?.refunds));
  const busy = (entry: WaitlistEntry, action: Action) =>
    pending()?.id === entry.id && pending()?.action === action;
  const expired = (entry: WaitlistEntry) =>
    entry.offer ? Date.parse(entry.offer.expiresAt) <= now() : false;

  return (
    <NavPage
      testID="waitlist"
      headerTitle={<PageTitle>{t("waitlist.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
      header={
        <View class="border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">{t("waitlist.title")}</Text>
        </View>
      }
    >
      <Screen>
        <View class="px-4 pt-3">
          <Segmented
            options={[
              { value: "active", label: t("waitlist.active") },
              { value: "all", label: t("waitlist.all") },
            ]}
            value={filter()}
            onChange={(value) => {
              page.set(1);
              filter.set(value);
            }}
          />
          <If when={list()?.policy && !list()?.policy.enabled}>
            <Text class="pt-2 text-sm text-muted-foreground">{t("waitlist.disabled")}</Text>
          </If>
        </View>
        <If
          when={!(list.error() && !list())}
          else={<ErrorState error={list.error()} onRetry={() => void reload()} />}
        >
          <If when={list()} else={<Loading />}>
            <List
              testID="waitlist-list"
              each={entries()}
              keyExtractor={(entry) => entry.id}
              estimatedItemSize={180}
              refreshing={list.loading() && list() !== undefined}
              onRefresh={() => void reload()}
              style={{ flex: 1 }}
              contentClass="p-4 gap-3"
              empty={() => (
                <EmptyState
                  title={filter() === "active" ? t("waitlist.emptyTitle") : t("waitlist.emptyAll")}
                  message={filter() === "active" ? t("waitlist.emptyMessage") : undefined}
                />
              )}
              footer={() => (
                <If when={hasMore()}>
                  <View class="flex-row justify-center py-2">
                    <Button
                      onPress={() => page.set(page() + 1)}
                      class="min-h-12 justify-center rounded-full border border-input px-5 active:bg-muted"
                    >
                      <Text class="text-sm font-semibold text-accent-text">{t("common.more")}</Text>
                    </Button>
                  </View>
                </If>
              )}
            >
              {(entry) => (
                <View
                  testID={`waitlist-${entry().id}`}
                  class="gap-1.5 rounded-(--radius-xl) border border-border bg-card p-4"
                >
                  <View class="flex-row items-center justify-between gap-3">
                    <Text class="flex-1 text-base font-semibold text-foreground">
                      {entry().clientName ?? t("waitlist.client")}
                    </Text>
                    <Pill
                      label={
                        entry().state === "offered" && expired(entry())
                          ? t("waitlist.offerExpired")
                          : STATE[entry().state].label()
                      }
                      tone={STATE[entry().state].tone}
                    />
                  </View>
                  <Text class="text-sm text-muted-foreground line-clamp-2">
                    {entry().serviceNames.join(" · ")}
                  </Text>
                  <Text class="text-sm text-foreground">{wanted(entry(), displayLocale())}</Text>

                  <If when={entry().state === "offered" ? entry().offer : null}>
                    {(offer) => (
                      <View class="mt-2 gap-0.5 rounded-(--radius-lg) bg-muted p-3">
                        <Text class="text-sm font-semibold text-foreground">
                          {t("waitlist.offerSlot", {
                            when: formatDateTime(offer().startsAt, displayLocale(), timeZone()),
                          })}
                        </Text>
                        <Text class="text-sm text-muted-foreground">
                          {[
                            offer().staffName,
                            formatMoney(offer().priceCents, offer().currency, displayLocale()),
                            t("waitlist.offerUntil", {
                              time: formatTime(offer().expiresAt, displayLocale(), timeZone()),
                            }),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                      </View>
                    )}
                  </If>

                  <If when={entry().bookedAppointment}>
                    {(booked) => (
                      <Button
                        onPress={() => nav.push({ kind: "appointment", id: booked().id })}
                        class="mt-1 min-h-12 justify-center active:bg-muted"
                      >
                        <Text class="text-sm font-semibold text-accent-text">
                          {t("waitlist.bookedFor", {
                            when: formatDateTime(booked().startsAt, displayLocale(), timeZone()),
                          })}
                        </Text>
                      </Button>
                    )}
                  </If>

                  <If when={failure()?.id === entry().id}>
                    <View
                      class="mt-2 rounded-(--radius-lg) bg-danger-soft p-3"
                      accessibilityLiveRegion="assertive"
                    >
                      <Text class="text-sm text-danger-fg">{failure()?.text}</Text>
                    </View>
                  </If>

                  <If
                    when={
                      entry().canManage &&
                      (entry().state === "waiting" || entry().state === "offered")
                    }
                  >
                    <View class="gap-2 pt-3">
                      <If
                        when={
                          entry().state === "offered" &&
                          !expired(entry()) &&
                          entry().offer?.policy.enabled &&
                          !permissions()?.refunds
                        }
                      >
                        <Text class="text-sm text-muted-foreground">
                          {t("waitlist.depositNeeded")}
                        </Text>
                      </If>
                      <If
                        when={
                          entry().state === "offered" && !expired(entry()) && canAccept(entry())
                        }
                      >
                        <ActionButton
                          testID={`accept-${entry().id}`}
                          label={t("waitlist.accept")}
                          busy={busy(entry(), "accept")}
                          disabled={pending() !== null}
                          onPress={() => void accept(entry())}
                        />
                      </If>
                      <View class="flex-row gap-2">
                        <If when={entry().state === "offered"}>
                          <ActionButton
                            testID={`decline-${entry().id}`}
                            class="flex-1"
                            tone="secondary"
                            label={t("waitlist.decline")}
                            busy={busy(entry(), "decline")}
                            disabled={pending() !== null}
                            onPress={() => void decline(entry())}
                          />
                        </If>
                        <ActionButton
                          testID={`book-${entry().id}`}
                          class="flex-1"
                          tone="secondary"
                          label={t("waitlist.newBooking")}
                          disabled={pending() !== null}
                          onPress={() =>
                            nav.push({ kind: "newBooking", clientId: entry().clientId })
                          }
                        />
                      </View>
                      <ActionButton
                        testID={`cancel-${entry().id}`}
                        tone="danger"
                        label={t("waitlist.cancel")}
                        busy={busy(entry(), "cancel")}
                        disabled={pending() !== null}
                        onPress={() => void cancel(entry())}
                      />
                    </View>
                  </If>
                </View>
              )}
            </List>
          </If>
        </If>
      </Screen>
    </NavPage>
  );
}

function actionFailure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "intake_required") return t("waitlist.intakeRequired");
    if (error.code === "invalid_state") {
      if (/expired/i.test(error.message)) return t("waitlist.offerGone");
      return t("waitlist.changed");
    }
    if (error.code === "version_conflict") return t("waitlist.changed");
  }
  return failureText(error);
}
