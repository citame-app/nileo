/**
 * A client's rewards: points (what they can spend, what is reserved or about to expire, every
 * movement, and a manual adjustment for whoever may refund) and stamp cards (give a card, correct
 * its stamps, issue and redeem its reward, void it).
 */
import { ApiError } from "@sob/api-client";
import type { StampCard } from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import {
  ActionButton,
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
  SectionTitle,
  Segmented,
  type PillTone,
} from "../../ui/kit";
import {
  confirm,
  dateTime,
  dayText,
  endOfDay,
  Field,
  Figure,
  FormActions,
  FormSheet,
  lastDay,
  Message,
  newKey,
  parseDay,
  shortDate,
} from "./shared";

type Statement = Awaited<ReturnType<ReturnType<typeof requireApi>["rewards"]["statement"]>>;
type Movement = Statement["movements"][number];
type StampSource = Awaited<ReturnType<ReturnType<typeof requireApi>["rewards"]["stampCards"]>>;

const MOVEMENT: Record<string, () => string> = {
  earn: () => t("sales.rewards.movement.earn"),
  adjustment: () => t("sales.rewards.movement.adjustment"),
  redemption: () => t("sales.rewards.movement.redemption"),
  redemption_return: () => t("sales.rewards.movement.redemptionReturn"),
  refund_adjustment: () => t("sales.rewards.movement.refundAdjustment"),
  expiry: () => t("sales.rewards.movement.expiry"),
  chain_redemption: () => t("sales.rewards.movement.chainRedemption"),
  chain_reversal: () => t("sales.rewards.movement.chainReversal"),
};
const movementLabel = (kind: string) =>
  (MOVEMENT[kind] ?? (() => t("sales.rewards.movement.other")))();

export const STAMP_STATE: Record<StampCard["state"], { label: () => string; tone: PillTone }> = {
  active: { label: () => t("sales.stamps.state.active"), tone: "success" },
  queued: { label: () => t("sales.stamps.state.queued"), tone: "accent" },
  completed: { label: () => t("sales.stamps.state.completed"), tone: "warning" },
  issued: { label: () => t("sales.stamps.state.issued"), tone: "warning" },
  redeemed: { label: () => t("sales.stamps.state.redeemed"), tone: "neutral" },
  expired: { label: () => t("sales.stamps.state.expired"), tone: "danger" },
  void: { label: () => t("sales.stamps.state.void"), tone: "neutral" },
};

export function ClientRewards(props: { clientId: string; name?: string }) {
  const canSee = () => permissions()?.commerce === true;
  return (
    <NavPage
      testID="client-rewards"
      headerTitle={<PageTitle>{props.name ?? t("sales.rewards.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
    >
      <Screen>
        <If when={permissions()} else={<Loading />}>
          <If
            when={canSee()}
            else={<EmptyState title={t("sales.noAccess")} message={t("sales.noAccessMessage")} />}
          >
            <Scroll class="flex-1" contentClass="p-4 pb-12">
              <If when={props.name}>
                <Text class="pb-1 text-2xl font-semibold text-foreground">{props.name ?? ""}</Text>
              </If>
              <PointsSection clientId={props.clientId} />
              <If when={permissions()?.clients}>
                <StampSection clientId={props.clientId} />
              </If>
            </Scroll>
          </If>
        </If>
      </Screen>
    </NavPage>
  );
}

function PointsSection(props: { clientId: string }) {
  const page = signal(1);
  let collected: Movement[] = [];
  const statement = resource(
    () => ({ id: props.clientId, page: page() }),
    async (query) => {
      const result = await requireApi().rewards.statement("admin", query.id, query.page);
      const kept =
        query.page === 1
          ? []
          : collected.filter((m) => !result.movements.some((r) => r.id === m.id));
      collected = [...kept, ...result.movements];
      return { ...result, movements: collected };
    },
  );
  const hasMore = computed(() => {
    const current = statement();
    return current
      ? current.pagination.page * current.pagination.pageSize < current.pagination.total
      : false;
  });
  const adjusting = signal(false);
  const notice = signal<string | null>(null);
  const canAdjust = () => permissions()?.refunds === true;

  function reload() {
    if (page() === 1) void statement.refetch();
    else page.set(1);
  }

  return (
    <View>
      <SectionTitle>{t("sales.rewards.points")}</SectionTitle>
      <If
        when={statement()}
        else={
          <If when={statement.error()} else={<Loading />}>
            <ErrorState error={statement.error()} onRetry={statement.refetch} />
          </If>
        }
      >
        {(loaded) => (
          <View class="gap-3">
            <If when={!loaded().policy.enabled}>
              <Message tone="info" text={t("sales.rewards.programmeOff")} />
            </If>
            <If when={notice()}>{(text) => <Message tone="success" text={text()} />}</If>
            <View class="flex-row flex-wrap gap-3">
              <Figure
                testID="points-available"
                label={t("sales.rewards.available")}
                value={String(loaded().availablePoints)}
              />
              <If when={loaded().reservedPoints > 0}>
                <Figure
                  label={t("sales.rewards.reserved")}
                  value={String(loaded().reservedPoints)}
                />
              </If>
              <If when={loaded().expiringPoints > 0}>
                <Figure
                  label={t("sales.rewards.expiring")}
                  value={String(loaded().expiringPoints)}
                />
              </If>
              <If when={loaded().debtPoints > 0}>
                <Figure label={t("sales.rewards.debt")} value={String(loaded().debtPoints)} />
              </If>
            </View>
            <If when={canAdjust()}>
              <ActionButton
                testID="points-adjust"
                tone="secondary"
                label={t("sales.rewards.adjust")}
                onPress={() => {
                  notice.set(null);
                  adjusting.set(true);
                }}
              />
            </If>
            <Card>
              <If
                when={loaded().movements.length > 0}
                else={<Row title={t("sales.rewards.noMovements")} />}
              >
                <Each of={loaded().movements}>
                  {(move, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        title={movementLabel(move().kind)}
                        subtitle={dateTime(move().createdAt)}
                        trailing={
                          <Text
                            class={`text-base font-semibold ${move().points < 0 ? "text-foreground" : "text-success-fg"}`}
                          >
                            {`${move().points > 0 ? "+" : ""}${move().points}`}
                          </Text>
                        }
                      />
                    </View>
                  )}
                </Each>
              </If>
            </Card>
            <If when={hasMore()}>
              <ActionButton
                tone="ghost"
                label={t("sales.loadMore")}
                busy={statement.loading()}
                onPress={() => page.set(page() + 1)}
              />
            </If>
            <FormSheet
              open={adjusting()}
              title={t("sales.rewards.adjust")}
              onClose={() => adjusting.set(false)}
            >
              <AdjustForm
                clientId={props.clientId}
                available={loaded().availablePoints}
                onClose={() => adjusting.set(false)}
                onSaved={(points) => {
                  adjusting.set(false);
                  notice.set(
                    points > 0
                      ? t("sales.rewards.added", { points })
                      : t("sales.rewards.removed", { points: -points }),
                  );
                  reload();
                }}
              />
            </FormSheet>
          </View>
        )}
      </If>
    </View>
  );
}

function AdjustForm(props: {
  clientId: string;
  available: number;
  onClose: () => void;
  onSaved: (points: number) => void;
}) {
  const direction = signal<"add" | "remove">("add");
  const amount = signal("");
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  let key = newKey();
  let uncertain = false;
  const edit = (set: (value: string) => void) => (value: string) => {
    set(value);
    if (!uncertain) key = newKey();
  };

  async function save() {
    if (busy()) return;
    const count = /^\d+$/.test(amount().trim()) ? Number(amount().trim()) : 0;
    if (!count || count > 1000000) return failure.set(t("sales.rewards.adjustInvalid"));
    const text = reason().trim();
    if (text.length < 8) return failure.set(t("sales.reasonShort", { count: 8 }));
    const points = direction() === "add" ? count : -count;
    const go = await confirm({
      title: t("sales.rewards.adjustTitle"),
      message:
        points > 0
          ? t("sales.rewards.adjustAdd", { points: count })
          : t("sales.rewards.adjustRemove", { points: count }),
      action: t("sales.rewards.adjust"),
      destructive: points < 0,
    });
    if (!go) return;
    busy.set(true);
    failure.set(null);
    try {
      await requireApi().rewards.adjust(props.clientId, {
        points,
        reason: text,
        idempotencyKey: key,
      });
      Haptics.notification("success");
      props.onSaved(points);
    } catch (error) {
      Haptics.notification("error");
      uncertain = !(error instanceof ApiError) || error.status >= 500;
      failure.set(uncertain ? t("sales.uncertain") : failureText(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <Segmented<"add" | "remove">
        options={[
          { value: "add", label: t("sales.rewards.add") },
          { value: "remove", label: t("sales.rewards.remove") },
        ]}
        value={direction()}
        onChange={(value) => {
          direction.set(value);
          if (!uncertain) key = newKey();
        }}
      />
      <Field
        testID="adjust-points"
        label={t("sales.rewards.pointsLabel")}
        hint={t("sales.rewards.availableHint", { points: props.available })}
        value={amount()}
        onChange={edit(amount.set)}
        keyboardType="number-pad"
        maxLength={7}
        disabled={busy()}
      />
      <Field
        testID="adjust-reason"
        label={t("sales.reason")}
        value={reason()}
        onChange={edit(reason.set)}
        placeholder={t("sales.reasonPlaceholder")}
        maxLength={300}
        disabled={busy()}
      />
      <If when={failure()}>{(text) => <Message text={text()} />}</If>
      <FormActions
        testID="adjust-save"
        label={t("sales.rewards.adjust")}
        busy={busy()}
        onSave={() => void save()}
        onCancel={props.onClose}
      />
    </View>
  );
}

type CardAction = "issue" | "edit" | "issue_reward" | "redeem" | "void";

function StampSection(props: { clientId: string }) {
  const source = resource(
    () => props.clientId,
    (id) => requireApi().rewards.stampCards(id),
  );
  const action = signal<{ type: CardAction; card?: StampCard } | null>(null);
  const notice = signal<{ text: string; tone: "success" | "danger" } | null>(null);
  const canEdit = () => source()?.canEdit ?? permissions()?.editClients === true;
  const canIssue = () => {
    const loaded = source();
    return (
      canEdit() &&
      loaded?.program.enabled === true &&
      !loaded.cards.some((card) => card.state === "active" || card.state === "queued")
    );
  };

  async function quick(type: "issue_reward" | "redeem", card: StampCard, loaded: StampSource) {
    const go = await confirm({
      title: type === "redeem" ? t("sales.stamps.redeemTitle") : t("sales.stamps.issueRewardTitle"),
      message: t(
        type === "redeem" ? "sales.stamps.redeemMessage" : "sales.stamps.issueRewardMessage",
        {
          reward: card.program.reward.name,
        },
      ),
      action: type === "redeem" ? t("sales.stamps.redeem") : t("sales.stamps.issueReward"),
    });
    if (!go) return;
    try {
      await requireApi().rewards.changeStampCard(card.id, {
        type,
        version: card.version,
        generation: loaded.generation,
        idempotencyKey: newKey(),
      });
      Haptics.notification("success");
      notice.set({
        text: type === "redeem" ? t("sales.stamps.redeemed") : t("sales.stamps.rewardIssued"),
        tone: "success",
      });
    } catch (error) {
      Haptics.notification("error");
      notice.set({ text: failureText(error), tone: "danger" });
    }
    void source.refetch();
  }

  return (
    <View>
      <SectionTitle>{t("sales.stamps.title")}</SectionTitle>
      <If
        when={source()}
        else={
          <If when={source.error()} else={<Loading />}>
            <ErrorState error={source.error()} onRetry={source.refetch} />
          </If>
        }
      >
        {(loaded) => (
          <View class="gap-3">
            <If when={notice()}>
              {(shown) => <Message text={shown().text} tone={shown().tone} />}
            </If>
            <If
              when={loaded().cards.length > 0}
              else={
                <Card class="p-4">
                  <Text class="text-sm text-muted-foreground">
                    {loaded().program.enabled
                      ? t("sales.stamps.none")
                      : t("sales.stamps.programOff")}
                  </Text>
                </Card>
              }
            >
              <Each of={loaded().cards}>
                {(card) => (
                  <StampCardView
                    card={card()}
                    canEdit={canEdit()}
                    onAction={(type) => {
                      notice.set(null);
                      if (type === "issue_reward" || type === "redeem")
                        void quick(type, card(), loaded());
                      else action.set({ type, card: card() });
                    }}
                  />
                )}
              </Each>
            </If>
            <If when={canIssue()}>
              <ActionButton
                testID="stamps-issue"
                tone="secondary"
                label={t("sales.stamps.issue")}
                onPress={() => {
                  notice.set(null);
                  action.set({ type: "issue" });
                }}
              />
            </If>
            <FormSheet
              open={action() !== null}
              title={
                action()?.type === "void"
                  ? t("sales.stamps.void")
                  : action()?.type === "edit"
                    ? t("sales.stamps.edit")
                    : t("sales.stamps.issue")
              }
              onClose={() => action.set(null)}
            >
              <If when={action()}>
                {(chosen) => (
                  <StampForm
                    type={chosen().type}
                    card={chosen().card}
                    clientId={props.clientId}
                    source={loaded()}
                    onClose={() => action.set(null)}
                    onDone={(text) => {
                      action.set(null);
                      notice.set({ text, tone: "success" });
                      void source.refetch();
                    }}
                    onStale={() => void source.refetch()}
                  />
                )}
              </If>
            </FormSheet>
          </View>
        )}
      </If>
    </View>
  );
}

function StampCardView(props: {
  card: StampCard;
  canEdit: boolean;
  onAction: (type: CardAction) => void;
}) {
  const card = () => props.card;
  const expiration = () => (card().completedAt ? card().rewardExpiresAt : card().stampExpiresAt);
  const next = (): "issue_reward" | "redeem" | null =>
    card().needsReview
      ? null
      : card().state === "completed"
        ? "issue_reward"
        : card().state === "issued"
          ? "redeem"
          : null;
  const adjustable = () =>
    !card().rewardIssuedAt && ["active", "queued", "completed", "expired"].includes(card().state);
  const voidable = () => card().state !== "void" && card().state !== "redeemed";
  return (
    <Card class="gap-3 p-4">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="flex-1 text-base font-semibold text-foreground">{card().program.name}</Text>
        <Pill label={STAMP_STATE[card().state].label()} tone={STAMP_STATE[card().state].tone} />
      </View>
      <View class="flex-row flex-wrap gap-2" accessibilityElementsHidden>
        <Each of={Array.from({ length: card().program.goal }, (_, i) => i + 1)}>
          {(position) => (
            <View
              class={`h-8 w-8 items-center justify-center rounded-full border ${position() <= card().stamps ? "border-primary bg-primary" : "border-border"}`}
            >
              <Text
                class={`text-xs font-semibold ${position() <= card().stamps ? "text-primary-foreground" : "text-muted-foreground"}`}
              >
                {position() <= card().stamps ? "✓" : String(position())}
              </Text>
            </View>
          )}
        </Each>
      </View>
      <Text testID={`stamps-progress-${card().id}`} class="text-sm text-foreground">
        {t("sales.stamps.progress", { stamps: card().stamps, goal: card().program.goal })}
      </Text>
      <Text class="text-sm text-muted-foreground">
        {t("sales.stamps.rewardIs", { reward: card().program.reward.name })}
      </Text>
      <If when={expiration()}>
        {(at) => (
          <Text class="text-sm text-muted-foreground">
            {t("sales.stamps.expires", { date: shortDate(at()) })}
          </Text>
        )}
      </If>
      <If when={card().needsReview}>
        <Message tone="warning" text={t("sales.stamps.needsReview")} />
      </If>
      <If when={props.canEdit}>
        <View class="gap-2">
          <If when={next()}>
            {(type) => (
              <ActionButton
                testID={`stamps-${type()}-${card().id}`}
                label={
                  type() === "redeem" ? t("sales.stamps.redeem") : t("sales.stamps.issueReward")
                }
                onPress={() => props.onAction(type())}
              />
            )}
          </If>
          <If when={adjustable()}>
            <ActionButton
              testID={`stamps-edit-${card().id}`}
              tone="secondary"
              label={t("sales.stamps.edit")}
              onPress={() => props.onAction("edit")}
            />
          </If>
          <If when={voidable()}>
            <ActionButton
              testID={`stamps-void-${card().id}`}
              tone="ghost"
              label={t("sales.stamps.void")}
              onPress={() => props.onAction("void")}
            />
          </If>
        </View>
      </If>
    </Card>
  );
}

/** Give a card, correct its stamps (and expiry), or void it. */
function StampForm(props: {
  type: CardAction;
  card?: StampCard;
  clientId: string;
  source: StampSource;
  onClose: () => void;
  onDone: (text: string) => void;
  onStale: () => void;
}) {
  const goal = () => props.card?.program.goal ?? props.source.program.goal;
  const initialDay = props.card?.stampExpiresAt ? lastDay(props.card.stampExpiresAt) : null;
  const count = signal(String(props.card?.stamps ?? props.source.program.welcomeStamps));
  const expiry = signal(initialDay ? dayText(initialDay) : "");
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const showCount = props.type === "issue" || props.type === "edit";
  const showReason = props.type === "edit" || props.type === "void";
  let key = newKey();
  let uncertain = false;
  const edit = (set: (value: string) => void) => (value: string) => {
    set(value);
    if (!uncertain) key = newKey();
  };

  async function save() {
    if (busy()) return;
    const stamps = /^\d+$/.test(count().trim()) ? Number(count().trim()) : null;
    if (showCount && (stamps === null || stamps > goal()))
      return failure.set(t("sales.stamps.countInvalid", { goal: goal() }));
    let expiresAt: string | null = null;
    if (showCount && expiry().trim()) {
      const day = parseDay(expiry());
      if (!day) return failure.set(t("sales.expiry.invalid"));
      expiresAt =
        day === initialDay && props.card?.stampExpiresAt
          ? props.card.stampExpiresAt
          : endOfDay(day);
    }
    const text = reason().trim();
    if (showReason && text.length < 8) return failure.set(t("sales.reasonShort", { count: 8 }));
    if (props.type === "void") {
      const go = await confirm({
        title: t("sales.stamps.voidTitle"),
        message: t("sales.stamps.voidMessage"),
        action: t("sales.stamps.void"),
        destructive: true,
      });
      if (!go) return;
    }
    busy.set(true);
    failure.set(null);
    const generation = props.source.generation;
    try {
      if (props.type === "issue") {
        await requireApi().rewards.issueStampCard({
          clientId: props.clientId,
          programVersion: props.source.programVersion,
          initialStamps: stamps ?? 0,
          ...(expiresAt ? { expiresAt } : {}),
          generation,
          idempotencyKey: key,
        });
      } else if (props.card && props.type === "edit") {
        await requireApi().rewards.changeStampCard(props.card.id, {
          type: "edit",
          version: props.card.version,
          generation,
          idempotencyKey: key,
          stamps: stamps ?? 0,
          expiresAt,
          reason: text,
        });
      } else if (props.card && props.type === "void") {
        await requireApi().rewards.changeStampCard(props.card.id, {
          type: "void",
          version: props.card.version,
          generation,
          idempotencyKey: key,
          reason: text,
        });
      }
      Haptics.notification("success");
      props.onDone(
        props.type === "issue"
          ? t("sales.stamps.issued")
          : props.type === "void"
            ? t("sales.stamps.voided")
            : t("sales.stamps.edited"),
      );
    } catch (error) {
      Haptics.notification("error");
      uncertain = !(error instanceof ApiError) || error.status >= 500;
      failure.set(uncertain ? t("sales.uncertain") : failureText(error));
      if (failureKind(error) === "conflict") props.onStale();
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <Text class="text-sm text-muted-foreground">
        {t("sales.stamps.rewardIs", {
          reward: (props.card?.program ?? props.source.program).reward.name,
        })}
      </Text>
      <If when={showCount}>
        <Field
          testID="stamp-count"
          label={props.type === "issue" ? t("sales.stamps.initial") : t("sales.stamps.count")}
          hint={t("sales.stamps.ofGoal", { goal: goal() })}
          value={count()}
          onChange={edit(count.set)}
          keyboardType="number-pad"
          maxLength={2}
          disabled={busy()}
        />
        <Field
          testID="stamp-expiry"
          label={t("sales.stamps.expiryDay")}
          hint={props.type === "issue" ? t("sales.stamps.defaultExpiry") : undefined}
          value={expiry()}
          onChange={edit(expiry.set)}
          placeholder={t("sales.expiry.placeholder")}
          keyboardType="numbers-and-punctuation"
          maxLength={10}
          disabled={busy()}
        />
      </If>
      <If when={showReason}>
        <Field
          testID="stamp-reason"
          label={t("sales.reason")}
          value={reason()}
          onChange={edit(reason.set)}
          placeholder={t("sales.reasonPlaceholder")}
          maxLength={300}
          disabled={busy()}
        />
      </If>
      <If when={failure()}>{(text) => <Message text={text()} />}</If>
      <FormActions
        testID="stamp-save"
        label={
          props.type === "void"
            ? t("sales.stamps.void")
            : props.type === "edit"
              ? t("sales.save")
              : t("sales.stamps.issue")
        }
        busy={busy()}
        onSave={() => void save()}
        onCancel={props.onClose}
      />
    </View>
  );
}
