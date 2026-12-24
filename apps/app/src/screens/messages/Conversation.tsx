/**
 * The conversation with one client, as a chat: newest message at the bottom, the staff's answers on
 * the right, and a bar to answer that rides on the keyboard. It loads again every 20 seconds while
 * it is open and the app is in front, and marks the client's messages read. Older messages load
 * page by page when the user scrolls back to the top.
 */
import { MESSAGE_MAX_LENGTH, type Message, type StaffMessagePage } from "@sob/contracts";
import {
  cleanup,
  computed,
  effect,
  keyboardFrame,
  List,
  lifecycle,
  type Resource,
  resource,
  safeAreaInsets,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Button, Input, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { dateIn, formatTime } from "../../format";
import {
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Screen,
} from "../../ui/kit";
import { dayLabel, threadsChanged } from "./shared";

/** How often an open conversation looks for new messages. */
export const POLL_MS = 20_000;
/** Past this many characters the bar says how many are left. */
const COUNT_FROM = MESSAGE_MAX_LENGTH - 200;

type Item = { kind: "message"; message: Message } | { kind: "day"; date: string };

/**
 * The messages shown, oldest first: the pages loaded by scrolling back, then the latest page (which
 * the polls replace), each message once.
 */
export function mergeMessages(earlier: Message[], latest: Message[]): Message[] {
  const ids = new Set(latest.map((message) => message.id));
  return [...earlier.filter((message) => !ids.has(message.id)), ...latest];
}

/** Newest first, as the inverted list lays it out, with each day's label above its first message. */
function chatItems(messages: Message[], zone: string): Item[] {
  const items: Item[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message;
    items.push({ kind: "message", message });
    const day = dateIn(new Date(message.createdAt), zone);
    const older = messages[i - 1];
    if (!older || dateIn(new Date(older.createdAt), zone) !== day) {
      items.push({ kind: "day", date: day });
    }
  }
  return items;
}

export function Conversation(props: { clientId: string }) {
  const api = requireApi();
  const insets = safeAreaInsets();
  const canReply = computed(() => permissions()?.editClients ?? false);
  const draft = signal("");
  const sending = signal(false);
  const failure = signal<string | null>(null);
  /** Kept across retries of one message, so a send that timed out is not posted twice. */
  let idempotencyKey: string | null = null;
  /** Bumped by each send: a load that started before it must not hide the message just sent. */
  let generation = 0;
  let opened = false;

  /** Pages older than the latest, loaded by scrolling back; oldest first. */
  const earlier = signal<Message[]>([]);
  /** Whether more remain before `earlier`; `null` until a page was loaded that way. */
  const earlierHasMore = signal<boolean | null>(null);
  const loadingEarlier = signal(false);
  const earlierFailure = signal<string | null>(null);

  const thread: Resource<StaffMessagePage> = resource(
    () => props.clientId,
    async (id, { signal: abort }): Promise<StaffMessagePage> => {
      const started = generation;
      let page: StaffMessagePage;
      if (!opened) {
        // Opening the conversation reads it: one request loads and marks it.
        page = await api.messages.read(id);
        opened = true;
        threadsChanged.update((n) => n + 1);
      } else {
        page = await api.messages.thread(id, abort);
        if (page.unread > 0) {
          page = await api.messages.read(id);
          threadsChanged.update((n) => n + 1);
        }
      }
      return started === generation ? page : (untracked(thread) ?? page);
    },
  );
  const messages = computed(() => mergeMessages(earlier(), thread()?.messages ?? []));
  const items = computed(() => chatItems(messages(), timeZone()));
  const hasEarlier = computed(() => earlierHasMore() ?? thread()?.hasEarlier ?? false);

  async function loadEarlier() {
    const oldest = messages()[0];
    if (!oldest || !hasEarlier() || loadingEarlier()) return;
    loadingEarlier.set(true);
    earlierFailure.set(null);
    try {
      const page = await api.messages.thread(props.clientId, undefined, oldest.id);
      earlier.set(mergeMessages(page.messages, earlier()));
      earlierHasMore.set(page.hasEarlier);
    } catch (error) {
      earlierFailure.set(failureText(error));
    } finally {
      loadingEarlier.set(false);
    }
  }

  // Polls while the page is open and the app in front; coming back to the app loads at once.
  let wasActive = true;
  effect(() => {
    const active = lifecycle() === "active";
    const returned = active && !wasActive;
    wasActive = active;
    if (!active) return;
    if (returned) untracked(() => void thread.refetch());
    const timer = setInterval(() => {
      if (!untracked(thread.loading) && !untracked(sending)) void thread.refetch();
    }, POLL_MS);
    cleanup(() => clearInterval(timer));
  });

  const length = computed(() => draft().trim().length);
  const tooLong = computed(() => length() > MESSAGE_MAX_LENGTH);
  const canSend = computed(() => length() > 0 && !tooLong() && !sending());

  async function send() {
    if (!canSend()) return;
    const body = draft().trim();
    idempotencyKey ??= crypto.randomUUID();
    sending.set(true);
    failure.set(null);
    try {
      const page = await api.messages.reply(props.clientId, { body, idempotencyKey });
      generation++;
      thread.mutate(page);
      draft.set("");
      idempotencyKey = null;
      threadsChanged.update((n) => n + 1);
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      failure.set(t("messages.sendFailed", { reason: failureText(error) }));
    } finally {
      sending.set(false);
    }
  }

  const title = () => thread()?.clientName || t("messages.conversation");

  return (
    <NavPage
      testID="conversation"
      hidesBottomBarWhenPushed
      headerTitle={<PageTitle>{title()}</PageTitle>}
      headerClass={PAGE_HEADER}
      header={
        <View class="border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">{title()}</Text>
        </View>
      }
    >
      <Screen>
        <View class="flex-1" style={{ paddingBottom: "env(keyboard-inset-height)" }}>
          <If
            when={!(thread.error() && !thread())}
            else={<ErrorState error={thread.error()} onRetry={() => void thread.refetch()} />}
          >
            <If when={thread()} else={<Loading />}>
              <List
                testID="conversation-list"
                each={items()}
                inverted
                keyExtractor={(item) =>
                  item.kind === "message" ? item.message.id : `day-${item.date}`
                }
                estimatedItemSize={64}
                style={{ flex: 1 }}
                contentClass="px-3 py-3 gap-1.5"
                keyboardDismissMode="interactive"
                keyboardShouldPersistTaps="handled"
                onLoadMore={() => void loadEarlier()}
                loadMoreThreshold={0.3}
                empty={() => (
                  <EmptyState
                    title={t("messages.emptyThread")}
                    message={canReply() ? t("messages.emptyThreadMessage") : undefined}
                  />
                )}
                footer={() => (
                  <If when={hasEarlier()}>
                    <View class="items-center gap-1 py-3">
                      <If when={earlierFailure()}>
                        <Text class="px-4 text-center text-xs text-danger-fg">
                          {earlierFailure()}
                        </Text>
                      </If>
                      <Button
                        testID="load-earlier"
                        onPress={() => void loadEarlier()}
                        busy={loadingEarlier()}
                        disabled={loadingEarlier()}
                        class="min-h-11 justify-center rounded-full border border-input px-4 active:bg-muted disabled:opacity-50"
                      >
                        <Text class="text-sm font-semibold text-accent-text">
                          {loadingEarlier() ? t("common.loading") : t("messages.loadEarlier")}
                        </Text>
                      </Button>
                    </View>
                  </If>
                )}
              >
                {(item) => (
                  <If
                    when={item().kind === "message"}
                    else={
                      <View class="items-center py-2">
                        <Text class="rounded-full bg-muted px-3 py-1 text-xs font-semibold text-muted-foreground">
                          {item().kind === "day"
                            ? dayLabel(
                                (item() as { date: string }).date,
                                new Date(),
                                displayLocale(),
                                timeZone(),
                              )
                            : ""}
                        </Text>
                      </View>
                    }
                  >
                    <Bubble message={(item() as { message: Message }).message} />
                  </If>
                )}
              </List>
            </If>
          </If>

          <If
            when={canReply()}
            else={
              <View
                class="border-t border-border bg-card px-4 pt-3"
                style={{ paddingBottom: 12 + insets().bottom }}
              >
                <Text class="text-center text-sm text-muted-foreground">
                  {t("messages.readOnly")}
                </Text>
              </View>
            }
          >
            <View
              class="border-t border-border bg-card px-3 pt-2"
              style={{ paddingBottom: 8 + (keyboardFrame().height > 0 ? 0 : insets().bottom) }}
            >
              <If when={failure()}>
                <Text testID="send-failure" class="px-1 pb-2 text-sm text-danger-fg">
                  {failure()}
                </Text>
              </If>
              <View class="flex-row items-end gap-2">
                <Input
                  testID="reply"
                  value={draft()}
                  onChange={(e) => {
                    draft.set(e.value);
                    if (failure()) failure.set(null);
                  }}
                  onSubmit={() => void send()}
                  multiline
                  submitBehavior="newline"
                  returnKeyType="default"
                  autoCapitalize="sentences"
                  placeholder={t("messages.placeholder")}
                  accessibilityLabel={t("messages.placeholder")}
                  readonly={sending()}
                  class="min-h-11 flex-1 rounded-(--radius-xl) border border-input bg-background px-3 py-2.5 text-base text-foreground placeholder:text-muted-foreground"
                  style={{ maxHeight: 140 }}
                />
                <Button
                  testID="send"
                  onPress={() => void send()}
                  disabled={!canSend()}
                  busy={sending()}
                  accessibilityLabel={t("messages.send")}
                  class="min-h-11 items-center justify-center rounded-(--radius-xl) bg-primary px-4 active:bg-primary-hover disabled:opacity-50"
                >
                  <Text class="text-base font-semibold text-primary-foreground">
                    {sending() ? t("messages.sending") : t("messages.send")}
                  </Text>
                </Button>
              </View>
              <If when={length() > COUNT_FROM}>
                <Text
                  class={`px-1 pt-1 text-right text-xs ${tooLong() ? "text-danger-fg" : "text-muted-foreground"}`}
                >
                  {tooLong()
                    ? t("messages.tooLong", { count: length() - MESSAGE_MAX_LENGTH })
                    : t("messages.charactersLeft", { count: MESSAGE_MAX_LENGTH - length() })}
                </Text>
              </If>
            </View>
          </If>
        </View>
      </Screen>
    </NavPage>
  );
}

function Bubble(props: { message: Message }) {
  const mine = () => props.message.author === "staff";
  const time = () => formatTime(props.message.createdAt, displayLocale(), timeZone());
  return (
    <View class={`max-w-[80%] gap-0.5 ${mine() ? "self-end items-end" : "self-start items-start"}`}>
      <View
        class={`rounded-(--radius-xl) px-3.5 py-2 ${mine() ? "bg-primary" : "border border-border bg-card"}`}
      >
        <Text class={`text-base ${mine() ? "text-primary-foreground" : "text-foreground"}`}>
          {props.message.body}
        </Text>
      </View>
      <Text class="px-1 text-xs text-muted-foreground">
        {mine() && props.message.staffName
          ? t("messages.staffMessage", { name: props.message.staffName, time: time() })
          : time()}
      </Text>
    </View>
  );
}
