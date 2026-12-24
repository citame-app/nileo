/**
 * The cash register (caja): open it with the float, follow what it should hold (cash sales,
 * refunds, cash put in or taken out), and close it with what was counted. The API keeps the
 * expected amount; the close sends the one the user reviewed, so a sale made meanwhile is never
 * closed unseen (`version_conflict`: look again). Opening carries its own id and every movement an
 * idempotency key, so a retry after a lost answer neither opens twice nor moves cash twice.
 */
import { ApiError } from "@sob/api-client";
import type { CashDrawers, CashSession } from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { AlertDialog, Input, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime, formatTime, sentenceCase } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  Divider,
  EmptyState,
  ErrorState,
  Loading,
  Pill,
  Row,
  Screen,
  SectionTitle,
  Segmented,
} from "../../ui/kit";
import { activeStaff, StaffChoice } from "../staff-choice";
import {
  canOpenAnother,
  drawerTitle,
  freeStaff,
  singleRegister,
  validReopenReason,
  withSession,
} from "./drawers";
import { isAmbiguous, moneyFailure } from "./errors";
import {
  euros,
  moneyChanged,
  newKey,
  onMoneyChanged,
  parseCents,
  unresolvedAttempts,
} from "./money";
import { AmountInput, Banner, FIELD, Field, MoneyPage, TotalRow } from "./parts";

type Movement = CashSession["movements"][number];
type MoveKind = "deposit" | "withdrawal";
/** A cash movement in doubt, as the form held it, and the register's movements then. */
type MoveDraft = { kind: MoveKind; amount: string; reason: string; movements: number };

/** The sum of a kind of movement (signed as the register sees it). */
function sum(session: CashSession, kinds: string[]): number {
  return session.movements
    .filter((movement) => kinds.includes(movement.kind))
    .reduce((total, movement) => total + movement.amountCents, 0);
}

function movementLabel(movement: Movement): string {
  switch (movement.kind) {
    case "sale":
      return t("money.register.kind.sale");
    case "refund":
      return t("money.register.kind.refund");
    case "deposit":
      return t("money.register.kind.deposit");
    case "withdrawal":
      return t("money.register.kind.withdrawal");
    default:
      return movement.kind;
  }
}

/** A signed amount: `+12,00 €` or `−5,00 €`. */
const signed = (cents: number) => `${cents < 0 ? "−" : "+"}${euros(Math.abs(cents))}`;

export function Register() {
  const drawers = resource(() => requireApi().commerce.cashDrawers());
  onMoneyChanged(() => drawers.refetch());
  const allowed = () => permissions()?.manageCash === true;
  const update = (session: CashSession) => {
    const current = drawers();
    if (current) drawers.mutate(withSession(current, session));
  };

  return (
    <MoneyPage testID="money-register" title={t("money.register.title")}>
      <Screen>
        <If when={allowed()} else={<EmptyState title={t("money.register.forbidden")} />}>
          <If
            when={drawers()}
            else={
              <If when={drawers.error()} else={<Loading />}>
                <ErrorState error={drawers.error()} onRetry={drawers.refetch} />
              </If>
            }
          >
            {(result) => (
              <Scroll class="flex-1" contentClass="p-4 pb-12" keyboardShouldPersistTaps="handled">
                <If
                  when={singleRegister(result()) ? result().sessions[0] : null}
                  else={
                    <DrawerOverview
                      drawers={result()}
                      onChanged={update}
                      onStale={() => void drawers.refetch()}
                    />
                  }
                >
                  {(session) => (
                    <OpenRegister
                      session={session()}
                      onChanged={update}
                      onStale={() => void drawers.refetch()}
                    />
                  )}
                </If>
              </Scroll>
            )}
          </If>
        </If>
      </Screen>
    </MoneyPage>
  );
}

/** One open drawer of several, opened from the register's list. */
export function DrawerPage(props: { id: string }) {
  const drawers = resource(() => requireApi().commerce.cashDrawers());
  onMoneyChanged(() => drawers.refetch());
  const allowed = () => permissions()?.manageCash === true;
  const open = () => drawers()?.sessions.find((s) => s.id === props.id) ?? null;
  const update = (session: CashSession) => {
    const current = drawers();
    if (current) drawers.mutate(withSession(current, session));
  };
  const title = () => {
    const session = open();
    return session ? drawerTitle(session, t("money.register.title")) : t("money.register.title");
  };

  return (
    <MoneyPage testID="money-drawer" title={title()}>
      <Screen>
        <If when={allowed()} else={<EmptyState title={t("money.register.forbidden")} />}>
          <If
            when={drawers()}
            else={
              <If when={drawers.error()} else={<Loading />}>
                <ErrorState error={drawers.error()} onRetry={drawers.refetch} />
              </If>
            }
          >
            <If
              when={open()}
              else={
                <EmptyState
                  title={t("money.drawers.closedTitle")}
                  message={t("money.drawers.closedMessage")}
                />
              }
            >
              {(session) => (
                <Scroll class="flex-1" contentClass="p-4 pb-12" keyboardShouldPersistTaps="handled">
                  <OpenRegister
                    session={session()}
                    onChanged={update}
                    onStale={() => void drawers.refetch()}
                  />
                </Scroll>
              )}
            </If>
          </If>
        </If>
      </Screen>
    </MoneyPage>
  );
}

/**
 * The drawers at a glance: the open ones (each opens its page), opening another while the
 * salon's maximum allows it, and the recently closed ones, which a manager can reopen.
 */
function DrawerOverview(props: {
  drawers: CashDrawers;
  onChanged: (session: CashSession) => void;
  onStale: () => void;
}) {
  const nav = useNav();
  const single = () => singleRegister(props.drawers);
  const reopening = signal<CashSession | null>(null);
  const lastClose = () => (single() ? (props.drawers.closed[0] ?? null) : null);

  return (
    <View>
      <If
        when={props.drawers.sessions.length > 0}
        else={
          <View class="gap-2 pb-2">
            <Pill label={t("money.register.closed")} tone="neutral" />
            <Text class="text-sm text-muted-foreground">{t("money.register.closedHint")}</Text>
          </View>
        }
      >
        <SectionTitle>{t("money.drawers.open")}</SectionTitle>
        <Card>
          <Each of={props.drawers.sessions}>
            {(session, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  testID={`money-drawer-${session().id}`}
                  title={drawerTitle(session(), t("money.register.title"))}
                  subtitle={[
                    t("money.drawers.expected", { amount: euros(session().expectedCents) }),
                    t("money.register.openSince", {
                      time: formatDateTime(session().openedAt, displayLocale(), timeZone()),
                    }),
                    session().reopenCount > 0
                      ? t("money.drawers.reopenedShort", { count: String(session().reopenCount) })
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  onPress={() => nav.push({ kind: "money.drawer", id: session().id })}
                />
              </View>
            )}
          </Each>
        </Card>
      </If>

      <If when={lastClose()}>
        {(last) => (
          <View>
            <SectionTitle>{t("money.register.lastClose")}</SectionTitle>
            <Card class="py-2">
              <TotalRow
                label={t("money.register.closedAt")}
                value={sentenceCase(
                  formatDateTime(last().closedAt ?? last().openedAt, displayLocale(), timeZone()),
                )}
              />
              <TotalRow label={t("money.register.expected")} value={euros(last().expectedCents)} />
              <TotalRow
                label={t("money.register.counted")}
                value={euros(last().countedCents ?? 0)}
              />
              <TotalRow
                strong
                testID="money-register-last-difference"
                label={t("money.register.difference")}
                value={signed(last().differenceCents ?? 0)}
              />
            </Card>
          </View>
        )}
      </If>

      <If
        when={canOpenAnother(props.drawers)}
        else={
          <Text class="px-1 pt-3 text-sm text-muted-foreground">
            {t("money.drawers.limit", { count: String(props.drawers.maxOpen) })}
          </Text>
        }
      >
        <OpenDrawerForm drawers={props.drawers} onOpened={props.onChanged} />
      </If>

      <If when={props.drawers.closed.length > 0 && (!single() || props.drawers.canReopen)}>
        <SectionTitle>{t("money.drawers.closed")}</SectionTitle>
        <Card>
          <Each of={props.drawers.closed}>
            {(session, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  testID={`money-closed-drawer-${session().id}`}
                  title={`${drawerTitle(session(), t("money.register.title"))} · ${formatDateTime(
                    session().closedAt ?? session().openedAt,
                    displayLocale(),
                    timeZone(),
                  )}`}
                  subtitle={t("money.drawers.closedSummary", {
                    counted: euros(session().countedCents ?? 0),
                    difference: signed(session().differenceCents ?? 0),
                  })}
                  trailing={
                    props.drawers.canReopen ? (
                      <ActionButton
                        testID={`money-reopen-${session().id}`}
                        tone="ghost"
                        label={t("money.drawers.reopen")}
                        onPress={() => reopening.set(session())}
                      />
                    ) : undefined
                  }
                />
              </View>
            )}
          </Each>
        </Card>
      </If>

      <Sheet
        open={reopening() !== null}
        onOpenChange={(event) => {
          if (!event.open) reopening.set(null);
        }}
        closeOnSwipe
        accessibilityLabel={t("money.drawers.reopenTitle")}
        popupClass="max-h-[90%] rounded-t-(--radius-xl) bg-card"
        backdropClass="bg-black/40"
      >
        <If when={reopening()}>
          {(session) => (
            <ReopenForm
              session={session()}
              onClose={() => reopening.set(null)}
              onDone={(reopened) => {
                reopening.set(null);
                props.onChanged(reopened);
              }}
              onStale={props.onStale}
            />
          )}
        </If>
      </Sheet>
    </View>
  );
}

/** Opening a drawer with its float; its name and professional when the salon has several. */
function OpenDrawerForm(props: { drawers: CashDrawers; onOpened: (session: CashSession) => void }) {
  const float = signal("");
  const name = signal("");
  const staffId = signal<string | null>(null);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const staff = activeStaff(() => props.drawers.perStaff);
  const several = () => !singleRegister(props.drawers);
  // The opening's id is its idempotency key: kept for a retry, new once the form changes.
  let sessionId = newKey();
  const edited = () => {
    sessionId = newKey();
    failure.set(null);
  };

  async function open() {
    const cents = float().trim() ? parseCents(float()) : 0;
    if (cents === null) {
      failure.set(t("money.register.amountInvalid"));
      Haptics.notification("error");
      return;
    }
    if (busy()) return;
    busy.set(true);
    failure.set(null);
    const label = name().trim();
    const owner = staffId();
    try {
      const session = await requireApi().commerce.openCash(cents, sessionId, {
        ...(several() && label ? { name: label } : {}),
        ...(props.drawers.perStaff && owner ? { staffId: owner } : {}),
      });
      Haptics.notification("success");
      sessionId = newKey();
      float.set("");
      name.set("");
      staffId.set(null);
      moneyChanged();
      props.onOpened(session);
    } catch (error) {
      Haptics.notification("error");
      // A lost answer retries with the same id; a refusal is a new opening next time.
      if (!isAmbiguous(error)) sessionId = newKey();
      failure.set(moneyFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <View>
      <SectionTitle>
        {props.drawers.sessions.length > 0
          ? t("money.drawers.openAnother")
          : t("money.register.openTitle")}
      </SectionTitle>
      <Card class="gap-4 p-4">
        <Field label={t("money.register.float")} hint={t("money.register.floatHint")}>
          <AmountInput
            testID="money-register-float"
            label={t("money.register.float")}
            value={float()}
            onChange={(value) => {
              float.set(value);
              edited();
            }}
          />
        </Field>
        <If when={several()}>
          <Field label={t("money.drawers.name")} hint={t("money.drawers.nameHint")}>
            <Input
              testID="money-drawer-name"
              accessibilityLabel={t("money.drawers.name")}
              value={name()}
              onChange={(event) => {
                name.set(event.value);
                edited();
              }}
              maxLength={60}
              class={FIELD}
            />
          </Field>
        </If>
        <If when={props.drawers.perStaff ? staff() : null}>
          {(members) => (
            <StaffChoice
              testID="money-drawer-staff"
              label={t("money.drawers.staff")}
              noneLabel={t("money.drawers.staffSelf")}
              staff={freeStaff(members(), props.drawers)}
              value={staffId()}
              onChange={(id) => {
                staffId.set(id);
                edited();
              }}
            />
          )}
        </If>
        <If when={failure()}>
          <Banner tone="danger" text={failure() ?? ""} />
        </If>
        <ActionButton
          testID="money-register-open"
          label={
            props.drawers.sessions.length > 0
              ? t("money.drawers.openAnother")
              : t("money.register.open")
          }
          busy={busy()}
          onPress={() => void open()}
        />
      </Card>
    </View>
  );
}

/** Reopening a counted drawer: the reason stays in the activity log with the previous count. */
function ReopenForm(props: {
  session: CashSession;
  onClose: () => void;
  onDone: (session: CashSession) => void;
  onStale: () => void;
}) {
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function reopen() {
    if (busy()) return;
    if (!validReopenReason(reason())) {
      failure.set(t("money.register.reasonRequired"));
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    try {
      const session = await requireApi().commerce.reopenCash(props.session.id, reason().trim());
      Haptics.notification("success");
      moneyChanged();
      props.onDone(session);
    } catch (error) {
      Haptics.notification("error");
      failure.set(moneyFailure(error));
      if (failureIsStale(error)) props.onStale();
    } finally {
      busy.set(false);
    }
  }

  return (
    <Scroll contentClass="gap-4 p-5 pb-8" keyboardShouldPersistTaps="handled">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Text class="text-xl font-display font-semibold text-foreground">{t("money.drawers.reopenTitle")}</Text>
      <Text class="text-sm text-muted-foreground">
        {t("money.drawers.closedSummary", {
          counted: euros(props.session.countedCents ?? 0),
          difference: signed(props.session.differenceCents ?? 0),
        })}
      </Text>
      <Field label={t("money.drawers.reopenReason")} hint={t("money.drawers.reopenHint")}>
        <Input
          testID="money-reopen-reason"
          accessibilityLabel={t("money.drawers.reopenReason")}
          value={reason()}
          onChange={(event) => {
            reason.set(event.value);
            failure.set(null);
          }}
          maxLength={300}
          class={FIELD}
        />
      </Field>
      <If when={failure()}>
        <Banner tone="danger" text={failure() ?? ""} />
      </If>
      <ActionButton
        testID="money-reopen-confirm"
        label={t("money.drawers.reopenConfirm")}
        busy={busy()}
        disabled={!validReopenReason(reason())}
        onPress={() => void reopen()}
      />
      <ActionButton tone="ghost" label={t("common.cancel")} onPress={props.onClose} />
    </Scroll>
  );
}

/** The register open: its totals, movements, cash in and out, and closing it. */
function OpenRegister(props: {
  session: CashSession;
  onChanged: (session: CashSession) => void;
  onStale: () => void;
}) {
  const counted = signal("");
  const closing = signal(false);
  const failure = signal<string | null>(null);
  const moving = signal(false);

  const countedCents = computed(() => (counted().trim() ? parseCents(counted()) : null));
  const difference = computed(() => {
    const value = countedCents();
    return value === null ? null : value - props.session.expectedCents;
  });

  async function close() {
    const value = countedCents();
    if (value === null) {
      failure.set(t("money.register.countInvalid"));
      Haptics.notification("error");
      return;
    }
    if (closing()) return;
    const { id, expectedCents: reviewed, reopenCount } = props.session;
    const gap = value - reviewed;
    // Busy from the confirmation on: a second tap cannot ask (and close) twice.
    closing.set(true);
    const { action } = await AlertDialog.show({
      title: t("money.register.closeTitle"),
      description:
        gap === 0
          ? t("money.register.closeMatches", { amount: euros(value) })
          : t("money.register.closeDifference", {
              amount: euros(value),
              expected: euros(reviewed),
              difference: signed(gap),
            }),
      actions: [
        { id: "back", label: t("common.cancel"), role: "cancel" },
        { id: "close", label: t("money.register.close") },
      ],
    });
    if (action !== "close") {
      closing.set(false);
      return;
    }
    failure.set(null);
    try {
      const closed = await requireApi().commerce.closeCash(id, value, reviewed, reopenCount);
      Haptics.notification("success");
      counted.set("");
      moneyChanged();
      props.onChanged(closed);
    } catch (error) {
      Haptics.notification("error");
      if (failureIsStale(error)) {
        failure.set(t("money.errors.registerChanged"));
        props.onStale();
      } else failure.set(moneyFailure(error));
    } finally {
      closing.set(false);
    }
  }

  return (
    <View>
      <View class="gap-2 pb-2">
        <Pill label={t("money.register.isOpen")} tone="success" />
        <If when={props.session.staffName && props.session.name}>
          <Text class="text-sm text-muted-foreground">
            {t("money.drawers.owner", { name: props.session.staffName ?? "" })}
          </Text>
        </If>
        <If when={props.session.reopenCount > 0}>
          <Text class="text-sm text-warning-fg">
            {t("money.drawers.reopened", { count: String(props.session.reopenCount) })}
          </Text>
        </If>
        <Text class="text-sm text-muted-foreground">
          {t("money.register.openSince", {
            time: formatDateTime(props.session.openedAt, displayLocale(), timeZone()),
          })}
        </Text>
      </View>

      <Card class="mt-2 py-2">
        <TotalRow label={t("money.register.float")} value={euros(props.session.openingCents)} />
        <TotalRow label={t("money.register.sales")} value={signed(sum(props.session, ["sale"]))} />
        <If when={sum(props.session, ["refund"]) !== 0}>
          <TotalRow
            label={t("money.register.refunds")}
            value={signed(sum(props.session, ["refund"]))}
          />
        </If>
        <If when={sum(props.session, ["deposit", "withdrawal"]) !== 0}>
          <TotalRow
            label={t("money.register.adjustments")}
            value={signed(sum(props.session, ["deposit", "withdrawal"]))}
          />
        </If>
        <TotalRow
          strong
          testID="money-register-expected"
          label={t("money.register.expected")}
          value={euros(props.session.expectedCents)}
        />
      </Card>

      <View class="pt-3">
        <ActionButton
          testID="money-register-move"
          tone="secondary"
          label={t("money.register.move")}
          onPress={() => moving.set(true)}
        />
      </View>

      <SectionTitle>{t("money.register.closeSection")}</SectionTitle>
      <Card class="gap-4 p-4">
        <Field label={t("money.register.counted")} hint={t("money.register.countedHint")}>
          <AmountInput
            testID="money-register-counted"
            label={t("money.register.counted")}
            value={counted()}
            onChange={(value) => {
              counted.set(value);
              failure.set(null);
            }}
          />
        </Field>
        <If when={difference() !== null}>
          <View
            class={`flex-row items-center justify-between rounded-(--radius-lg) px-4 py-3 ${difference() === 0 ? "bg-success-soft" : "bg-warning-soft"}`}
          >
            <Text class={`text-base ${difference() === 0 ? "text-success-fg" : "text-warning-fg"}`}>
              {t("money.register.difference")}
            </Text>
            <Text
              testID="money-register-difference"
              class={`text-xl font-display font-semibold ${difference() === 0 ? "text-success-fg" : "text-warning-fg"}`}
            >
              {signed(difference() ?? 0)}
            </Text>
          </View>
        </If>
        <If when={failure()}>
          <Banner tone="danger" text={failure() ?? ""} />
        </If>
        <ActionButton
          testID="money-register-close"
          label={t("money.register.close")}
          busy={closing()}
          onPress={() => void close()}
        />
      </Card>

      <If when={props.session.movements.length > 0}>
        <SectionTitle>{t("money.register.movements")}</SectionTitle>
        <Card>
          <Each of={[...props.session.movements].reverse()}>
            {(movement, index) => (
              <View>
                <If when={index() > 0}>
                  <Divider />
                </If>
                <Row
                  title={movementLabel(movement())}
                  subtitle={`${formatTime(movement().createdAt, displayLocale(), timeZone())}${movement().reason ? ` · ${movement().reason}` : ""}`}
                  trailing={
                    <Text
                      class={`text-base ${movement().amountCents < 0 ? "text-danger-fg" : "text-foreground"}`}
                    >
                      {signed(movement().amountCents)}
                    </Text>
                  }
                />
              </View>
            )}
          </Each>
        </Card>
      </If>

      <Sheet
        open={moving()}
        onOpenChange={(event) => {
          if (!event.open) moving.set(false);
        }}
        closeOnSwipe
        accessibilityLabel={t("money.register.move")}
        popupClass="max-h-[90%] rounded-t-(--radius-xl) bg-card"
        backdropClass="bg-black/40"
      >
        <If when={moving()}>
          <MovementForm
            session={props.session}
            onClose={() => moving.set(false)}
            onDone={(session) => {
              moving.set(false);
              props.onChanged(session);
            }}
          />
        </If>
      </Sheet>
    </View>
  );
}

function failureIsStale(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "version_conflict" || error.status === 409);
}

/** Cash put in (change for the till) or taken out (to the bank, a purchase), with why. */
function MovementForm(props: {
  session: CashSession;
  onClose: () => void;
  onDone: (session: CashSession) => void;
}) {
  // A movement whose answer was lost resumes as it was sent when the sheet opens again.
  const scope = `cash:${props.session.id}`;
  const pending = unresolvedAttempts.get<MoveDraft>(scope);
  const kind = signal<MoveKind>(pending?.draft.kind ?? "withdrawal");
  const amount = signal(pending?.draft.amount ?? "");
  const reason = signal(pending?.draft.reason ?? "");
  const busy = signal<"save" | "check" | null>(null);
  const failure = signal<string | null>(pending ? t("money.uncertain.message") : null);
  /** The last movement may have been saved: only the same one can be retried, or checked. */
  const uncertain = signal(pending !== undefined);
  let key = pending?.key ?? newKey();
  const edited = () => {
    if (uncertain()) return;
    key = newKey();
    failure.set(null);
  };

  async function save() {
    if (busy()) return;
    const cents = parseCents(amount());
    if (cents === null || cents <= 0) return fail(t("money.register.amountInvalid"));
    if (kind() === "withdrawal" && cents > props.session.expectedCents)
      return fail(t("money.errors.notEnoughCash"));
    if (reason().trim().length < 3) return fail(t("money.register.reasonRequired"));
    // Busy from the confirmation on: a second tap cannot ask (and move cash) twice.
    busy.set("save");
    const { action } = await AlertDialog.show({
      title:
        kind() === "deposit"
          ? t("money.register.depositTitle", { amount: euros(cents) })
          : t("money.register.withdrawalTitle", { amount: euros(cents) }),
      description: reason().trim(),
      actions: [
        { id: "back", label: t("common.cancel"), role: "cancel" },
        { id: "save", label: t("money.register.moveConfirm") },
      ],
    });
    if (action !== "save") {
      busy.set(null);
      return;
    }
    failure.set(null);
    try {
      const session = await requireApi().commerce.adjustCash({
        sessionId: props.session.id,
        kind: kind(),
        amountCents: cents,
        reason: reason().trim(),
        idempotencyKey: key,
      });
      unresolvedAttempts.settle(scope);
      Haptics.notification("success");
      moneyChanged();
      props.onDone(session);
    } catch (error) {
      Haptics.notification("error");
      // A refused movement is a new attempt next time; a lost answer retries with the same key.
      if (isAmbiguous(error)) {
        if (!uncertain())
          unresolvedAttempts.set<MoveDraft>(scope, {
            key,
            draft: {
              kind: kind(),
              amount: amount(),
              reason: reason(),
              movements: props.session.movements.length,
            },
          });
        uncertain.set(true);
        failure.set(t("money.uncertain.message"));
        return;
      }
      if (uncertain()) {
        unresolvedAttempts.settle(scope);
        uncertain.set(false);
      }
      key = newKey();
      failure.set(moneyFailure(error));
    } finally {
      busy.set(null);
    }
  }

  /** Looks at the register again: a new movement means the lost one was saved. */
  async function check() {
    const attempt = unresolvedAttempts.get<MoveDraft>(scope);
    if (busy() || !attempt) return;
    busy.set("check");
    try {
      const { sessions, closed } = await requireApi().commerce.cashDrawers();
      const session = [...sessions, ...closed].find((s) => s.id === props.session.id) ?? null;
      unresolvedAttempts.settle(scope);
      uncertain.set(false);
      key = newKey();
      if (session && session.movements.length > attempt.draft.movements) {
        moneyChanged();
        props.onDone(session);
      } else failure.set(t("money.uncertain.notThrough"));
    } catch (error) {
      failure.set(moneyFailure(error));
    } finally {
      busy.set(null);
    }
  }

  function fail(message: string) {
    failure.set(message);
    Haptics.notification("error");
  }

  return (
    <Scroll contentClass="gap-4 p-5 pb-8" keyboardShouldPersistTaps="handled">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Text class="text-xl font-display font-semibold text-foreground">{t("money.register.move")}</Text>
      <Segmented<MoveKind>
        options={[
          { value: "withdrawal", label: t("money.register.kind.withdrawal") },
          { value: "deposit", label: t("money.register.kind.deposit") },
        ]}
        value={kind()}
        onChange={(value) => {
          if (uncertain()) return;
          kind.set(value);
          edited();
        }}
      />
      <Field label={t("money.register.amount")}>
        <AmountInput
          testID="money-register-move-amount"
          label={t("money.register.amount")}
          value={amount()}
          readonly={uncertain()}
          onChange={(value) => {
            amount.set(value);
            edited();
          }}
        />
      </Field>
      <Field label={t("money.register.reason")}>
        <Input
          testID="money-register-move-reason"
          accessibilityLabel={t("money.register.reason")}
          value={reason()}
          readonly={uncertain()}
          onChange={(event) => {
            reason.set(event.value);
            edited();
          }}
          placeholder={t("money.register.reasonPlaceholder")}
          maxLength={300}
          class={FIELD}
        />
      </Field>
      <If when={failure()}>
        <Banner tone="danger" text={failure() ?? ""} />
      </If>
      <ActionButton
        testID="money-register-move-save"
        label={uncertain() ? t("money.uncertain.retry") : t("money.register.moveConfirm")}
        busy={busy() === "save"}
        disabled={busy() !== null}
        onPress={() => void save()}
      />
      <If when={uncertain()}>
        <ActionButton
          testID="money-register-move-check"
          tone="secondary"
          label={t("money.uncertain.check")}
          busy={busy() === "check"}
          disabled={busy() !== null}
          onPress={() => void check()}
        />
      </If>
      <ActionButton tone="ghost" label={t("common.cancel")} onPress={props.onClose} />
    </Scroll>
  );
}
