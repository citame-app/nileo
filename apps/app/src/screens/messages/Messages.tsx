/** The conversations with clients, newest first: who wrote, what was said last and what is unread. */
import type { MessageThread } from "@sob/contracts";
import { computed, effect, List, lifecycle, resource, signal, Text, untracked, View } from "nsh";
import { Button, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  Avatar,
  EmptyState,
  ErrorState,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Screen,
  Segmented,
} from "../../ui/kit";
import { WhatsAppDeskEntry, WhatsAppDeskSheet } from "../whatsapp/WhatsAppDesk";
import { shortWhen, threadsChanged } from "./shared";

type Filter = "all" | "unread";

export function Messages() {
  const nav = useNav();
  const filter = signal<Filter>("all");
  const page = signal(1);
  const deskOpen = signal(false);
  let collected: MessageThread[] = [];
  const threads = resource(
    () => ({ unread: filter() === "unread", page: page() }),
    async (query, { signal: abort }) => {
      const result = await requireApi().messages.threads(
        query.unread ? { page: query.page, unread: "1" } : { page: query.page },
        abort,
      );
      // The next page goes below the ones shown; the first one starts over.
      const kept =
        query.page === 1
          ? []
          : collected.filter((c) => !result.threads.some((n) => n.clientId === c.clientId));
      collected = [...kept, ...result.threads];
      return { ...result, threads: collected };
    },
  );
  const entries = computed(() => threads()?.threads ?? []);
  const hasMore = computed(() => {
    const current = threads();
    return current ? current.page * current.pageSize < current.total : false;
  });

  function refresh() {
    if (untracked(page) !== 1) page.set(1);
    else void threads.refetch();
  }

  function loadMore() {
    if (threads.loading() || !hasMore()) return;
    page.set(page() + 1);
  }

  // A conversation read or answered, or the app back in front: the list may have moved.
  let seen = untracked(threadsChanged);
  effect(() => {
    const changed = threadsChanged();
    if (changed === seen) return;
    seen = changed;
    untracked(refresh);
  });
  let wasActive = true;
  effect(() => {
    const active = lifecycle() === "active";
    if (active && !wasActive) untracked(refresh);
    wasActive = active;
  });

  const unreadLabel = () => {
    const count = threads()?.unreadThreads ?? 0;
    return count > 0 ? `${t("messages.unread")} (${count})` : t("messages.unread");
  };

  return (
    <NavPage
      testID="messages"
      headerTitle={<PageTitle>{t("messages.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
      header={
        <View class="border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">{t("messages.title")}</Text>
        </View>
      }
    >
      <Screen>
        <WhatsAppDeskEntry onOpen={() => deskOpen.set(true)} />
        <View class="px-4 pt-3">
          <Segmented
            options={[
              { value: "all", label: t("messages.all") },
              { value: "unread", label: unreadLabel() },
            ]}
            value={filter()}
            onChange={(value) => {
              page.set(1);
              filter.set(value);
            }}
          />
        </View>
        <If
          when={!(threads.error() && !threads())}
          else={<ErrorState error={threads.error()} onRetry={refresh} />}
        >
          <If when={threads()} else={<Loading />}>
            <List
              testID="messages-list"
              each={entries()}
              keyExtractor={(thread) => thread.clientId}
              estimatedItemSize={88}
              refreshing={threads.loading() && threads() !== undefined && page() === 1}
              onRefresh={refresh}
              onLoadMore={loadMore}
              loadMoreThreshold={0.5}
              style={{ flex: 1 }}
              contentClass="py-2"
              empty={() => (
                <EmptyState
                  title={
                    filter() === "unread" ? t("messages.emptyUnread") : t("messages.emptyTitle")
                  }
                  message={
                    filter() === "unread"
                      ? t("messages.emptyUnreadMessage")
                      : t("messages.emptyMessage")
                  }
                />
              )}
              footer={() => (
                <If when={hasMore() && threads.loading()}>
                  <Loading />
                </If>
              )}
            >
              {(thread) => (
                <Button
                  testID={`thread-${thread().clientId}`}
                  onPress={() => nav.push({ kind: "conversation", clientId: thread().clientId })}
                  accessibilityLabel={
                    thread().unread > 0
                      ? `${thread().clientName}, ${t("messages.unreadCount", { count: thread().unread })}`
                      : thread().clientName
                  }
                  class="min-h-16 flex-row items-center gap-3 px-4 py-3 active:bg-muted focus-visible:bg-muted"
                >
                  <Avatar name={thread().clientName} size={44} />
                  <View class="flex-1 gap-0.5">
                    <View class="flex-row items-center gap-2">
                      <Text
                        class={`flex-1 text-base text-foreground line-clamp-1 ${thread().unread > 0 ? "font-semibold" : ""}`}
                      >
                        {thread().clientName}
                      </Text>
                      <Text
                        class={`text-xs ${thread().unread > 0 ? "font-semibold text-accent-text" : "text-muted-foreground"}`}
                      >
                        {shortWhen(thread().lastAt, new Date(), displayLocale(), timeZone())}
                      </Text>
                    </View>
                    <View class="flex-row items-start gap-2">
                      <Text
                        class={`flex-1 text-sm line-clamp-2 ${thread().unread > 0 ? "text-foreground" : "text-muted-foreground"}`}
                      >
                        {thread().lastAuthor === "staff" ? t("messages.you") : ""}
                        {thread().preview}
                      </Text>
                      <If when={thread().unread > 0}>
                        <View class="min-w-6 items-center rounded-full bg-primary px-2 py-0.5">
                          <Text class="text-xs font-semibold text-primary-foreground">
                            {thread().unread > 99 ? "99+" : String(thread().unread)}
                          </Text>
                        </View>
                      </If>
                    </View>
                  </View>
                </Button>
              )}
            </List>
          </If>
        </If>
      </Screen>
      <WhatsAppDeskSheet open={deskOpen()} onClose={() => deskOpen.set(false)} />
    </NavPage>
  );
}
