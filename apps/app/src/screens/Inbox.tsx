/** Booking changes the salon should know about: new, moved and cancelled appointments. */
import type { CalendarNotice } from "@sob/contracts";
import { computed, List, resource, signal, Text, View } from "nsh";
import { Button, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { requireApi } from "../data/api";
import { displayLocale } from "../data/preferences";
import { timeZone } from "../data/workspace";
import { formatDateTime, sentenceCase } from "../format";
import { useNav } from "../nav";
import {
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
} from "../ui/kit";
import { PendingApprovalsList, refreshPendingApprovals } from "./PendingApprovals";

type Filter = "open" | "archived" | "pending";

const KIND: Record<CalendarNotice["kind"], { label: () => string; tone: PillTone }> = {
  new: { label: () => t("inbox.new"), tone: "success" },
  rescheduled: { label: () => t("inbox.rescheduled"), tone: "warning" },
  cancelled: { label: () => t("inbox.cancelled"), tone: "danger" },
};

/** How many open notices there are, for the tab's badge. Refreshed by the inbox and on launch. */
export const openNotices = signal<number | null>(null);

export async function refreshOpenNotices() {
  void refreshPendingApprovals();
  try {
    const page = await requireApi().calendarInbox.list({ archived: "false" });
    openNotices.set(page.total);
  } catch {
    // The badge is a hint; the inbox itself shows the error.
  }
}

export function Inbox() {
  const nav = useNav();
  const open = (id: string) => nav.push({ kind: "appointment", id });
  const filter = signal<Filter>("open");
  const page = signal(1);
  const failure = signal<string | null>(null);
  let collected: CalendarNotice[] = [];
  const inbox = resource(
    () => ({ archived: filter() === "archived" ? "true" : "false", page: page() }) as const,
    async (query, { signal: abort }) => {
      const result = await requireApi().calendarInbox.list(
        { archived: query.archived, page: query.page },
        abort,
      );
      if (query.archived === "false") openNotices.set(result.total);
      // "More" adds the next page below the ones shown; a refresh of the first starts over.
      const kept =
        query.page === 1 ? [] : collected.filter((n) => !result.entries.some((e) => e.id === n.id));
      collected = [...kept, ...result.entries];
      return { ...result, entries: collected };
    },
  );
  const entries = computed(() => inbox()?.entries ?? []);
  const hasMore = computed(() => {
    const current = inbox();
    return current ? current.page * current.pageSize < current.total : false;
  });

  async function archive(notice: CalendarNotice) {
    failure.set(null);
    try {
      await requireApi().calendarInbox.archive([notice.id], filter() === "open");
      page.set(1);
      await inbox.refetch();
    } catch (error) {
      failure.set(failureText(error));
    }
  }

  return (
    <NavPage
      testID="inbox"
      headerTitle={<PageTitle>{t("tabs.inbox")}</PageTitle>}
      headerClass={PAGE_HEADER}
      header={
        <View class="border-b border-border px-4 py-3">
          <Text class="pb-3 text-xl font-display font-semibold text-foreground">{t("tabs.inbox")}</Text>
        </View>
      }
    >
      <Screen>
        <View class="px-4 pt-3">
          <Segmented
            options={[
              { value: "open", label: t("inbox.open") },
              { value: "pending", label: t("approvals.tab") },
              { value: "archived", label: t("inbox.archived") },
            ]}
            value={filter()}
            onChange={(value) => {
              page.set(1);
              filter.set(value);
            }}
          />
          <If when={failure()}>
            <Text class="pt-2 text-sm text-danger-fg">{failure()}</Text>
          </If>
        </View>
        <If when={filter() === "pending"}>
          <PendingApprovalsList onOpen={open} />
        </If>
        <If when={filter() !== "pending"}>
          <If
            when={!(inbox.error() && !inbox())}
            else={<ErrorState error={inbox.error()} onRetry={inbox.refetch} />}
          >
            <If when={inbox()} else={<Loading />}>
              <List
                testID="inbox-list"
                each={entries()}
                keyExtractor={(notice) => notice.id}
                estimatedItemSize={96}
                refreshing={inbox.loading() && inbox() !== undefined}
                onRefresh={inbox.refetch}
                style={{ flex: 1 }}
                contentClass="p-4 gap-3"
                empty={() => (
                  <EmptyState
                    title={filter() === "open" ? t("inbox.emptyTitle") : t("inbox.emptyArchived")}
                    message={filter() === "open" ? t("inbox.emptyMessage") : undefined}
                  />
                )}
                footer={() => (
                  <If when={hasMore()}>
                    <View class="flex-row justify-center gap-3 py-2">
                      <Button
                        onPress={() => page.set(page() + 1)}
                        class="rounded-full border border-input px-4 py-2 active:bg-muted"
                      >
                        <Text class="text-sm font-semibold text-accent-text">
                          {t("common.more")}
                        </Text>
                      </Button>
                    </View>
                  </If>
                )}
              >
                {(notice) => (
                  <View class="overflow-hidden rounded-(--radius-xl) border border-border bg-card">
                    <Button
                      onPress={() => open(notice().appointmentId)}
                      class="gap-1.5 p-4 active:bg-muted"
                    >
                      <View class="flex-row items-center justify-between">
                        <Pill label={KIND[notice().kind].label()} tone={KIND[notice().kind].tone} />
                        <Text class="text-xs text-muted-foreground">
                          {sentenceCase(
                            formatDateTime(notice().createdAt, displayLocale(), timeZone()),
                          )}
                        </Text>
                      </View>
                      <Text class="text-base font-semibold text-foreground">
                        {notice().clientName}
                      </Text>
                      <Text class="text-sm text-muted-foreground line-clamp-2">
                        {notice().serviceNames.join(" · ")}
                      </Text>
                      <Text class="text-sm text-foreground">
                        {sentenceCase(
                          formatDateTime(notice().appointmentStartsAt, displayLocale(), timeZone()),
                        )}
                      </Text>
                    </Button>
                    <View class="h-px bg-border" />
                    <Button
                      onPress={() => void archive(notice())}
                      class="items-center py-2.5 active:bg-muted"
                    >
                      <Text class="text-sm font-semibold text-accent-text">
                        {filter() === "open" ? t("inbox.archive") : t("inbox.unarchive")}
                      </Text>
                    </Button>
                  </View>
                )}
              </List>
            </If>
          </If>
        </If>
      </Screen>
    </NavPage>
  );
}
