/**
 * Clients' reviews: how they rate the centre (1 to 5 stars), read them newest, best or worst
 * first, reply in the centre's name, publish them on the booking site or hide them with a reason,
 * and copy a published one the client allowed for social use to share it. Every change sends the
 * version shown; a review changed meanwhile reloads.
 */
import { REVIEW_AUTO_DELAY_HOURS, type ReviewPrivate, type ReviewSort } from "@sob/contracts";
import { Clipboard, computed, List, resource, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, salon, timeZone } from "../../data/workspace";
import { formatDateTime } from "../../format";
import {
  ActionButton,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  Pill,
  type PillTone,
  Row,
  Segmented,
  HeaderActions,
} from "../../ui/kit";
import {
  confirm,
  Field,
  FormMessage,
  FormSheet,
  formatCount,
  HBars,
  HeaderButton,
  Notice,
  Page,
  SheetActions,
  useSave,
} from "./parts";
import { distributionRows, formatAverage, nextPage, reviewShareText } from "./review-insights";

type Filter = "pending" | "published" | "hidden" | "all";
type Status = ReviewPrivate["status"];

const STATUS: Record<Status, { label: () => string; tone: PillTone }> = {
  pending: { label: () => t("business.reviews.pending"), tone: "warning" },
  published: { label: () => t("business.reviews.published"), tone: "success" },
  hidden: { label: () => t("business.reviews.hidden"), tone: "neutral" },
  withdrawn: { label: () => t("business.reviews.withdrawn"), tone: "neutral" },
};

const AUTO_CHOICES: (number | null)[] = [null, ...REVIEW_AUTO_DELAY_HOURS];

type Editing = { review: ReviewPrivate; kind: "reply" | "hide" } | null;

export function Reviews() {
  const canSee = () => permissions()?.editCatalog === true;
  const filter = signal<Filter>("pending");
  const sort = signal<ReviewSort>("recent");
  /** The page to read: the first, or after the last one shown. */
  const page = signal<{ before: string } | { offset: number } | null>(null);
  const editing = signal<Editing>(null);
  const pending = signal<string | null>(null);
  const notice = signal<{ id: string; text: string } | null>(null);

  let collected: ReviewPrivate[] = [];
  const list = resource(
    () => (canSee() ? { filter: filter(), sort: sort(), page: page() } : null),
    async (query) => {
      const result = await requireApi().reviews.admin({
        ...(query.filter === "all" ? {} : { status: query.filter }),
        ...(query.sort === "recent" ? {} : { sort: query.sort }),
        ...(query.page ?? {}),
      });
      collected = query.page ? [...collected, ...result.reviews] : result.reviews;
      return { ...result, reviews: collected };
    },
  );
  const reviews = computed(() => list()?.reviews ?? []);
  // The distribution is best-effort: the list works without it (older servers).
  const summary = resource(
    () => (canSee() ? 1 : null),
    () =>
      requireApi()
        .reviews.summary()
        .catch(() => null),
  );

  // Automatic requests need commercial email; without it the button stays hidden.
  const automatic = resource(
    () => (canSee() ? 1 : null),
    () =>
      requireApi()
        .reviews.automatic()
        .catch(() => null),
  );
  const automaticOpen = signal(false);
  const automaticSave = useSave(failureText);
  async function setAutomatic(delayHours: number | null) {
    await automaticSave.run(async () => {
      automatic.mutate(await requireApi().reviews.setAutomatic({ delayHours }));
      automaticOpen.set(false);
      return true;
    });
  }

  function reload() {
    if (page() === null) void list.refetch();
    else page.set(null);
    void summary.refetch();
  }

  async function share(review: ReviewPrivate) {
    pending.set(review.id);
    notice.set(null);
    try {
      // The API checks the client's permission (and its version) before handing the review out.
      const social = await requireApi().reviews.social(review.id);
      const result = await Clipboard.writeText(
        reviewShareText({ ...social, salonName: salon()?.name ?? null }),
      );
      if (result === "failed") throw new Error("Clipboard");
      Haptics.notification("success");
      notice.set({ id: review.id, text: t("business.reviews.shareCopied") });
    } catch (error) {
      Haptics.notification("error");
      notice.set({ id: review.id, text: failureText(error) });
    } finally {
      pending.set(null);
    }
  }

  async function moderate(review: ReviewPrivate, status: "published" | "hidden", reason?: string) {
    await requireApi().reviews.moderate(review.id, {
      version: review.version,
      status,
      ...(reason ? { reason } : {}),
    });
  }

  async function publish(review: ReviewPrivate) {
    const ok = await confirm({
      title: t("business.reviews.publishTitle"),
      message: t("business.reviews.publishMessage", { name: review.publicName ?? "" }),
      action: t("business.reviews.publish"),
    });
    if (!ok) return;
    pending.set(review.id);
    notice.set(null);
    try {
      await moderate(review, "published");
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      notice.set({ id: review.id, text: failureText(error) });
    } finally {
      pending.set(null);
      reload();
    }
  }

  return (
    <Page
      testID="business-reviews"
      title={t("business.reviews.title")}
      headerRight={
        <HeaderActions when={automatic()?.emailEnabled}>
          <HeaderButton
            testID="reviews-automatic"
            label={t("business.reviews.autoButton")}
            onPress={() => automaticOpen.set(true)}
          />
        </HeaderActions>
      }
    >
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
          <If when={summary()}>
            {(current) => (
              <View
                testID="reviews-summary"
                class="flex-row items-center gap-4 rounded-(--radius-xl) border border-border bg-card"
              >
                <View class="items-center gap-0.5 pl-4">
                  <Text class="text-3xl font-semibold text-foreground">
                    {formatAverage(current().average, displayLocale())}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("business.reviews.totalPublished", {
                      count: formatCount(current().total, displayLocale()),
                    })}
                  </Text>
                </View>
                <View class="flex-1">
                  <HBars
                    testID="reviews-distribution"
                    rows={distributionRows(current()).map((row) => ({
                      key: String(row.rating),
                      label: t("business.reviews.starsShort", { count: String(row.rating) }),
                      value: row.count,
                      display: formatCount(row.count, displayLocale()),
                    }))}
                  />
                </View>
              </View>
            )}
          </If>
          <Segmented<ReviewSort>
            options={[
              { value: "recent", label: t("business.reviews.sortRecent") },
              { value: "best", label: t("business.reviews.sortBest") },
              { value: "worst", label: t("business.reviews.sortWorst") },
            ]}
            value={sort()}
            onChange={(value) => {
              page.set(null);
              sort.set(value);
            }}
          />
          <Segmented<Filter>
            options={[
              { value: "pending", label: t("business.reviews.pendingTab") },
              { value: "published", label: t("business.reviews.publishedTab") },
              { value: "hidden", label: t("business.reviews.hiddenTab") },
              { value: "all", label: t("business.reviews.all") },
            ]}
            value={filter()}
            onChange={(value) => {
              page.set(null);
              filter.set(value);
            }}
          />
        </View>
        <If
          when={!(list.error() && !list())}
          else={<ErrorState error={list.error()} onRetry={reload} />}
        >
          <If when={list()} else={<Loading />}>
            <List
              testID="reviews-list"
              each={reviews()}
              keyExtractor={(review) => review.id}
              estimatedItemSize={200}
              refreshing={list.loading() && list() !== undefined}
              onRefresh={reload}
              onLoadMore={() => {
                const current = list();
                const next = current ? nextPage(sort(), current) : null;
                if (next && !list.loading()) page.set(next);
              }}
              style={{ flex: 1 }}
              contentClass="p-4 gap-3"
              empty={() => (
                <EmptyState
                  title={t("business.reviews.emptyTitle")}
                  message={t("business.reviews.emptyMessage")}
                />
              )}
            >
              {(review) => (
                <View
                  testID={`review-${review().id}`}
                  class="gap-2 rounded-(--radius-xl) border border-border bg-card p-4"
                >
                  <View class="flex-row items-center justify-between gap-3">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-base font-semibold text-foreground">
                        {review().publicName ?? t("business.reviews.anonymous")}
                      </Text>
                      <Text
                        class="text-base text-accent-text"
                        accessibilityLabel={t("business.reviews.stars", {
                          count: String(review().rating ?? 0),
                        })}
                      >
                        {stars(review().rating)}
                      </Text>
                    </View>
                    <Pill
                      label={STATUS[review().status].label()}
                      tone={STATUS[review().status].tone}
                    />
                  </View>
                  <If when={review().body}>
                    <Text class="text-base text-foreground">{review().body}</Text>
                  </If>
                  <Text class="text-xs text-muted-foreground">
                    {[
                      formatDateTime(review().createdAt, displayLocale(), timeZone()),
                      review()
                        .services.map((s) => s.name)
                        .join(" · "),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  <If when={review().status === "hidden" && review().moderationReason}>
                    <Text class="text-sm text-muted-foreground">
                      {t("business.reviews.hiddenBecause", {
                        reason: review().moderationReason ?? "",
                      })}
                    </Text>
                  </If>
                  <If when={review().reply}>
                    <View class="gap-0.5 rounded-(--radius-lg) bg-muted p-3">
                      <Text class="text-xs font-semibold text-muted-foreground">
                        {t("business.reviews.yourReply")}
                      </Text>
                      <Text class="text-sm text-foreground">{review().reply}</Text>
                    </View>
                  </If>
                  <If when={notice()?.id === review().id}>
                    <Notice text={notice()?.text ?? ""} />
                  </If>
                  <If when={review().status !== "withdrawn" && review().body}>
                    <View class="flex-row flex-wrap gap-2 pt-1">
                      <If when={review().status === "published"}>
                        <ActionButton
                          testID={`reply-${review().id}`}
                          class="flex-1"
                          tone="secondary"
                          label={
                            review().reply
                              ? t("business.reviews.editReply")
                              : t("business.reviews.reply")
                          }
                          disabled={pending() !== null}
                          onPress={() => editing.set({ review: review(), kind: "reply" })}
                        />
                      </If>
                      <If when={review().status !== "published"}>
                        <ActionButton
                          testID={`publish-${review().id}`}
                          class="flex-1"
                          label={t("business.reviews.publish")}
                          busy={pending() === review().id}
                          disabled={pending() !== null || !review().sourceEligible}
                          onPress={() => void publish(review())}
                        />
                      </If>
                      <If
                        when={
                          review().status === "published" &&
                          review().allowSocialUse &&
                          review().rating !== null
                        }
                      >
                        <ActionButton
                          testID={`share-${review().id}`}
                          class="flex-1"
                          tone="secondary"
                          label={t("business.reviews.share")}
                          busy={pending() === review().id}
                          disabled={pending() !== null}
                          onPress={() => void share(review())}
                        />
                      </If>
                      <If when={review().status !== "hidden"}>
                        <ActionButton
                          testID={`hide-${review().id}`}
                          class="flex-1"
                          tone="secondary"
                          label={t("business.reviews.hide")}
                          disabled={pending() !== null}
                          onPress={() => editing.set({ review: review(), kind: "hide" })}
                        />
                      </If>
                    </View>
                    <If when={review().status !== "published" && !review().sourceEligible}>
                      <Text class="text-xs text-muted-foreground">
                        {t("business.reviews.notEligible")}
                      </Text>
                    </If>
                  </If>
                </View>
              )}
            </List>
          </If>
        </If>
        <FormSheet
          open={automaticOpen()}
          title={t("business.reviews.autoTitle")}
          onClose={() => automaticOpen.set(false)}
        >
          <Text class="text-sm text-muted-foreground">{t("business.reviews.autoHint")}</Text>
          <View class="overflow-hidden rounded-(--radius-lg) border border-border">
            <Each of={AUTO_CHOICES}>
              {(hours) => (
                <Row
                  testID={`reviews-automatic-${hours() ?? "off"}`}
                  title={
                    hours() === null
                      ? t("business.reviews.autoOff")
                      : t("business.reviews.autoHours", { hours: String(hours()) })
                  }
                  selected={(automatic()?.delayHours ?? null) === hours()}
                  onPress={() => void setAutomatic(hours())}
                />
              )}
            </Each>
          </View>
          <If when={automaticSave.failure()}>
            <Notice text={automaticSave.failure() ?? ""} />
          </If>
        </FormSheet>
        <FormSheet
          open={editing() !== null}
          title={
            editing()?.kind === "hide"
              ? t("business.reviews.hideTitle")
              : t("business.reviews.replyTitle")
          }
          onClose={() => editing.set(null)}
        >
          <If when={editing()}>
            {(current) => (
              <ReviewForm
                editing={current()}
                onClose={() => editing.set(null)}
                onSaved={() => {
                  editing.set(null);
                  reload();
                }}
                onConflict={(id, text) => {
                  editing.set(null);
                  notice.set({ id, text });
                  reload();
                }}
                moderate={moderate}
              />
            )}
          </If>
        </FormSheet>
      </If>
    </Page>
  );
}

function stars(rating: number | null): string {
  const value = rating ?? 0;
  return "★".repeat(value) + "☆".repeat(5 - value);
}

function ReviewForm(props: {
  editing: NonNullable<Editing>;
  onClose: () => void;
  onSaved: () => void;
  onConflict: (id: string, text: string) => void;
  moderate: (
    review: ReviewPrivate,
    status: "published" | "hidden",
    reason?: string,
  ) => Promise<void>;
}) {
  const review = props.editing.review;
  const hiding = props.editing.kind === "hide";
  const text = signal(hiding ? "" : (review.reply ?? ""));
  const save = useSave(failureText);

  async function submit(remove = false) {
    await save.run(async () => {
      const value = text().trim();
      try {
        if (hiding) {
          if (value.length < 1) throw new FormMessage(t("business.reviews.reasonRequired"));
          await props.moderate(review, "hidden", value);
        } else if (remove) {
          const ok = await confirm({
            title: t("business.reviews.removeReplyTitle"),
            message: t("business.reviews.removeReplyMessage"),
            action: t("business.reviews.removeReply"),
            destructive: true,
          });
          if (!ok) return false;
          await requireApi().reviews.reply(review.id, review.version, null);
        } else {
          if (!value) throw new FormMessage(t("business.reviews.replyRequired"));
          if (value === (review.reply ?? ""))
            throw new FormMessage(t("business.reviews.noChanges"));
          await requireApi().reviews.reply(review.id, review.version, value);
        }
      } catch (error) {
        if (failureKind(error) === "conflict") {
          Haptics.notification("error");
          props.onConflict(review.id, failureText(error));
          return false;
        }
        throw error;
      }
      props.onSaved();
      return true;
    });
  }

  return (
    <View class="gap-4">
      <If when={!hiding}>
        <View class="gap-1 rounded-(--radius-lg) bg-muted p-3">
          <Text class="text-sm font-semibold text-foreground">{review.publicName ?? ""}</Text>
          <Text class="text-sm text-foreground line-clamp-4">{review.body ?? ""}</Text>
        </View>
      </If>
      <Field
        testID="review-text"
        label={hiding ? t("business.reviews.reason") : t("business.reviews.replyLabel")}
        value={text()}
        onChange={text.set}
        multiline
        maxLength={hiding ? 300 : 1000}
        placeholder={
          hiding ? t("business.reviews.reasonPlaceholder") : t("business.reviews.replyPlaceholder")
        }
        hint={hiding ? t("business.reviews.reasonHint") : t("business.reviews.replyHint")}
      />
      <SheetActions
        testID="review-save"
        saveLabel={hiding ? t("business.reviews.hide") : t("business.reviews.sendReply")}
        destructive={hiding}
        busy={save.busy()}
        failure={save.failure()}
        onSave={() => void submit()}
        onCancel={props.onClose}
      />
      <If when={!hiding && review.reply}>
        <Button
          testID="review-remove-reply"
          onPress={() => void submit(true)}
          disabled={save.busy()}
          class="min-h-12 items-center justify-center rounded-(--radius-lg) active:bg-muted"
        >
          <Text class="text-base font-semibold text-danger-fg">
            {t("business.reviews.removeReply")}
          </Text>
        </Button>
      </If>
    </View>
  );
}
