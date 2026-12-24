/**
 * Rewards: find a client to see (and adjust) their points and stamp cards; the owner also sees
 * and edits how points are earned and spent, and the salon's stamp card.
 */
import type { ReviewedLoyaltyPolicy } from "@sob/contracts";
import { resource, Scroll, signal, Text, View } from "nsh";
import { NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { isOwner, permissions } from "../../data/workspace";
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
  SectionTitle,
} from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import {
  ClientPicker,
  centsText,
  euros,
  Field,
  FormActions,
  FormSheet,
  Message,
  parseCents,
} from "./shared";

type StampProgram = Awaited<ReturnType<ReturnType<typeof requireApi>["rewards"]["stampProgram"]>>;

const percent = (basisPoints: number) => `${centsText(basisPoints).replace(/,00$/, "")} %`;
const whole = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : null);

export function Rewards() {
  const nav = useNav();
  const canSee = () => permissions()?.commerce === true;
  const lookup = signal<{ id: string; name: string } | null>(null);

  return (
    <NavPage
      testID="rewards"
      headerTitle={<PageTitle>{t("sales.rewards.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
    >
      <Screen>
        <If when={permissions()} else={<Loading />}>
          <If
            when={canSee()}
            else={<EmptyState title={t("sales.noAccess")} message={t("sales.noAccessMessage")} />}
          >
            <Scroll
              class="flex-1"
              contentClass="gap-2 p-4 pb-12"
              keyboardShouldPersistTaps="handled"
            >
              <Card class="gap-3 p-4">
                <Text class="text-base font-semibold text-foreground">
                  {t("sales.rewards.clientTitle")}
                </Text>
                <ClientPicker
                  testID="rewards-client"
                  label={t("sales.rewards.clientLabel")}
                  value={lookup()}
                  onChange={(client) => {
                    lookup.set(null);
                    if (client)
                      nav.push({
                        kind: "sales.clientRewards",
                        clientId: client.id,
                        name: client.name,
                      });
                  }}
                />
              </Card>
              <If
                when={isOwner()}
                else={
                  <Text class="pt-2 text-sm text-muted-foreground">
                    {t("sales.rewards.ownerOnly")}
                  </Text>
                }
              >
                <PointsPolicy />
                <StampProgramCard />
              </If>
            </Scroll>
          </If>
        </If>
      </Screen>
    </NavPage>
  );
}

function PointsPolicy() {
  const policy = resource(() => requireApi().rewards.policy());
  const editing = signal(false);
  const notice = signal<string | null>(null);
  return (
    <View>
      <SectionTitle>{t("sales.rewards.points")}</SectionTitle>
      <If
        when={policy()}
        else={
          <If when={policy.error()} else={<Loading />}>
            <ErrorState error={policy.error()} onRetry={policy.refetch} />
          </If>
        }
      >
        {(loaded) => (
          <View class="gap-2">
            <If when={notice()}>{(text) => <Message tone="success" text={text()} />}</If>
            <Card>
              <Row
                title={loaded().enabled ? t("sales.rewards.on") : t("sales.rewards.off")}
                subtitle={t("sales.rewards.pointsProgramme")}
                trailing={
                  <Pill
                    label={loaded().enabled ? t("sales.rewards.active") : t("sales.rewards.paused")}
                    tone={loaded().enabled ? "success" : "neutral"}
                  />
                }
              />
              <Divider />
              <Row
                title={t("sales.rewards.earnRule", {
                  points: loaded().pointsPerStep,
                  amount: euros(loaded().earnEveryCents),
                })}
                subtitle={t("sales.rewards.earning")}
              />
              <Divider />
              <Row
                title={t("sales.rewards.pointWorth", { amount: euros(loaded().redeemValueCents) })}
                subtitle={t("sales.rewards.spending")}
              />
              <Divider />
              <Row
                title={percent(loaded().maximumDiscountBasisPoints)}
                subtitle={t("sales.rewards.maximum")}
              />
              <Divider />
              <Row
                title={
                  loaded().expiryDays
                    ? t("sales.rewards.expiryDays", { days: loaded().expiryDays ?? 0 })
                    : t("sales.rewards.noExpiry")
                }
                subtitle={t("sales.rewards.expiry")}
              />
              <Divider />
              <Row
                testID="rewards-edit-policy"
                title={t("sales.rewards.editPolicy")}
                onPress={() => {
                  notice.set(null);
                  editing.set(true);
                }}
              />
            </Card>
            <FormSheet
              open={editing()}
              title={t("sales.rewards.editPolicy")}
              onClose={() => editing.set(false)}
            >
              <PolicyForm
                policy={loaded()}
                onClose={() => editing.set(false)}
                onSaved={(saved) => {
                  policy.mutate(saved);
                  editing.set(false);
                  notice.set(t("sales.rewards.policySaved"));
                }}
                onStale={() => void policy.refetch()}
              />
            </FormSheet>
          </View>
        )}
      </If>
    </View>
  );
}

function PolicyForm(props: {
  policy: ReviewedLoyaltyPolicy;
  onClose: () => void;
  onSaved: (policy: ReviewedLoyaltyPolicy) => void;
  onStale: () => void;
}) {
  const enabled = signal(props.policy.enabled);
  const earnEvery = signal(centsText(props.policy.earnEveryCents));
  const points = signal(String(props.policy.pointsPerStep));
  const worth = signal(centsText(props.policy.redeemValueCents));
  const maximum = signal(centsText(props.policy.maximumDiscountBasisPoints).replace(/,00$/, ""));
  const expiry = signal(props.policy.expiryDays ? String(props.policy.expiryDays) : "");
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function save() {
    if (busy()) return;
    const earnEveryCents = parseCents(earnEvery());
    const pointsPerStep = whole(points());
    const redeemValueCents = parseCents(worth());
    const maximumDiscountBasisPoints = parseCents(maximum());
    const expiryDays = expiry().trim() ? whole(expiry()) : null;
    if (!earnEveryCents || earnEveryCents < 100) return failure.set(t("sales.rewards.earnInvalid"));
    if (!pointsPerStep || pointsPerStep > 100) return failure.set(t("sales.rewards.pointsInvalid"));
    if (!redeemValueCents || redeemValueCents > 10000)
      return failure.set(t("sales.rewards.worthInvalid"));
    if (!maximumDiscountBasisPoints || maximumDiscountBasisPoints > 10000)
      return failure.set(t("sales.rewards.maximumInvalid"));
    if (expiry().trim() && (expiryDays === null || expiryDays < 30 || expiryDays > 3650))
      return failure.set(t("sales.rewards.expiryInvalid"));
    busy.set(true);
    failure.set(null);
    try {
      const saved = await requireApi().rewards.savePolicy({
        ...props.policy,
        enabled: enabled(),
        earnEveryCents,
        pointsPerStep,
        redeemValueCents,
        maximumDiscountBasisPoints,
        expiryDays,
      });
      Haptics.notification("success");
      props.onSaved(saved);
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
      if (failureKind(error) === "conflict") props.onStale();
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <Toggle
        testID="policy-enabled"
        label={t("sales.rewards.pointsProgramme")}
        hint={t("sales.rewards.enabledHint")}
        checked={enabled()}
        onChange={enabled.set}
        disabled={busy()}
      />
      <Field
        testID="policy-earn-every"
        label={t("sales.rewards.earnEvery")}
        value={earnEvery()}
        onChange={earnEvery.set}
        keyboardType="decimal-pad"
        maxLength={10}
        disabled={busy()}
      />
      <Field
        testID="policy-points"
        label={t("sales.rewards.pointsPerStep")}
        value={points()}
        onChange={points.set}
        keyboardType="number-pad"
        maxLength={3}
        disabled={busy()}
      />
      <Field
        testID="policy-worth"
        label={t("sales.rewards.worth")}
        value={worth()}
        onChange={worth.set}
        keyboardType="decimal-pad"
        maxLength={8}
        disabled={busy()}
      />
      <Field
        testID="policy-maximum"
        label={t("sales.rewards.maximumLabel")}
        value={maximum()}
        onChange={maximum.set}
        keyboardType="decimal-pad"
        maxLength={6}
        disabled={busy()}
      />
      <Field
        testID="policy-expiry"
        label={t("sales.rewards.expiryLabel")}
        hint={t("sales.rewards.expiryHint")}
        value={expiry()}
        onChange={expiry.set}
        placeholder={t("sales.rewards.noExpiry")}
        keyboardType="number-pad"
        maxLength={4}
        disabled={busy()}
      />
      <If when={failure()}>{(text) => <Message text={text()} />}</If>
      <FormActions
        testID="policy-save"
        label={t("sales.save")}
        busy={busy()}
        onSave={() => void save()}
        onCancel={props.onClose}
      />
    </View>
  );
}

function StampProgramCard() {
  const program = resource(() => requireApi().rewards.stampProgram());
  const editing = signal(false);
  const notice = signal<string | null>(null);
  return (
    <View>
      <SectionTitle>{t("sales.stamps.title")}</SectionTitle>
      <If
        when={program()}
        else={
          <If when={program.error()} else={<Loading />}>
            <ErrorState error={program.error()} onRetry={program.refetch} />
          </If>
        }
      >
        {(loaded) => (
          <View class="gap-2">
            <If when={notice()}>{(text) => <Message tone="success" text={text()} />}</If>
            <Card>
              <Row
                title={loaded().program.name}
                subtitle={t("sales.stamps.card")}
                trailing={
                  <Pill
                    label={
                      loaded().program.enabled
                        ? t("sales.rewards.active")
                        : t("sales.rewards.paused")
                    }
                    tone={loaded().program.enabled ? "success" : "neutral"}
                  />
                }
              />
              <Divider />
              <Row
                title={t("sales.stamps.goalRule", {
                  goal: loaded().program.goal,
                  reward: loaded().program.reward.name,
                })}
                subtitle={t("sales.stamps.reward")}
              />
              <If when={loaded().program.welcomeStamps > 0}>
                <Divider />
                <Row
                  title={String(loaded().program.welcomeStamps)}
                  subtitle={t("sales.stamps.welcome")}
                />
              </If>
              <If when={loaded().program.minimumSpendCents > 0}>
                <Divider />
                <Row
                  title={euros(loaded().program.minimumSpendCents)}
                  subtitle={t("sales.stamps.minimumSpend")}
                />
              </If>
              <Divider />
              <Row
                title={
                  loaded().program.stampExpiryDays
                    ? t("sales.rewards.expiryDays", { days: loaded().program.stampExpiryDays ?? 0 })
                    : t("sales.rewards.noExpiry")
                }
                subtitle={t("sales.stamps.stampExpiry")}
              />
              <Divider />
              <Row
                testID="stamps-edit-program"
                title={t("sales.stamps.editProgram")}
                onPress={() => {
                  notice.set(null);
                  editing.set(true);
                }}
              />
            </Card>
            <FormSheet
              open={editing()}
              title={t("sales.stamps.editProgram")}
              onClose={() => editing.set(false)}
            >
              <ProgramForm
                current={loaded()}
                onClose={() => editing.set(false)}
                onSaved={(saved) => {
                  program.mutate(saved);
                  editing.set(false);
                  notice.set(t("sales.stamps.programSaved"));
                }}
                onStale={() => void program.refetch()}
              />
            </FormSheet>
          </View>
        )}
      </If>
    </View>
  );
}

/**
 * The stamp card's everyday terms. The reward's link to the catalogue, the qualifying services and
 * the card's look stay as they are (edited on the web). Cards already given keep their terms.
 */
function ProgramForm(props: {
  current: StampProgram;
  onClose: () => void;
  onSaved: (program: StampProgram) => void;
  onStale: () => void;
}) {
  const terms = props.current.program;
  const enabled = signal(terms.enabled);
  const name = signal(terms.name);
  const goal = signal(String(terms.goal));
  const welcome = signal(String(terms.welcomeStamps));
  const reward = signal(terms.reward.name);
  const minimum = signal(terms.minimumSpendCents ? centsText(terms.minimumSpendCents) : "");
  const stampDays = signal(terms.stampExpiryDays ? String(terms.stampExpiryDays) : "");
  const rewardDays = signal(terms.rewardExpiryDays ? String(terms.rewardExpiryDays) : "");
  const automatic = signal(terms.automaticIssue);
  const busy = signal(false);
  const failure = signal<string | null>(null);

  const days = (text: string) => {
    if (!text.trim()) return null;
    const value = whole(text);
    return value && value <= 3650 ? value : undefined;
  };

  async function save() {
    if (busy()) return;
    const goalValue = whole(goal());
    const welcomeValue = whole(welcome());
    const minimumCents = minimum().trim() ? parseCents(minimum()) : 0;
    const stampExpiryDays = days(stampDays());
    const rewardExpiryDays = days(rewardDays());
    if (!name().trim()) return failure.set(t("sales.stamps.nameRequired"));
    if (!reward().trim()) return failure.set(t("sales.stamps.rewardRequired"));
    if (!goalValue || goalValue > 15) return failure.set(t("sales.stamps.goalInvalid"));
    if (welcomeValue === null || welcomeValue >= goalValue)
      return failure.set(t("sales.stamps.welcomeInvalid"));
    if (minimumCents === null) return failure.set(t("sales.stamps.minimumInvalid"));
    if (stampExpiryDays === undefined || rewardExpiryDays === undefined)
      return failure.set(t("sales.stamps.daysInvalid"));
    busy.set(true);
    failure.set(null);
    try {
      const saved = await requireApi().rewards.saveStampProgram({
        version: props.current.version,
        generation: props.current.generation,
        existingCards: "keep",
        program: {
          ...terms,
          enabled: enabled(),
          name: name().trim(),
          goal: goalValue,
          welcomeStamps: welcomeValue,
          minimumSpendCents: minimumCents,
          stampExpiryDays,
          rewardExpiryDays,
          automaticIssue: automatic(),
          reward: { ...terms.reward, name: reward().trim() },
        },
      });
      Haptics.notification("success");
      props.onSaved(saved);
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
      if (failureKind(error) === "conflict") props.onStale();
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <Toggle
        testID="program-enabled"
        label={t("sales.stamps.enabled")}
        hint={t("sales.stamps.enabledHint")}
        checked={enabled()}
        onChange={enabled.set}
        disabled={busy()}
      />
      <Field
        testID="program-name"
        label={t("sales.stamps.name")}
        value={name()}
        onChange={name.set}
        maxLength={80}
        disabled={busy()}
      />
      <Field
        testID="program-goal"
        label={t("sales.stamps.goal")}
        hint={t("sales.stamps.goalHint")}
        value={goal()}
        onChange={goal.set}
        keyboardType="number-pad"
        maxLength={2}
        disabled={busy()}
      />
      <Field
        testID="program-reward"
        label={t("sales.stamps.rewardName")}
        value={reward()}
        onChange={reward.set}
        maxLength={120}
        disabled={busy()}
      />
      <Field
        testID="program-welcome"
        label={t("sales.stamps.welcome")}
        value={welcome()}
        onChange={welcome.set}
        keyboardType="number-pad"
        maxLength={2}
        disabled={busy()}
      />
      <Field
        testID="program-minimum"
        label={t("sales.stamps.minimumSpend")}
        value={minimum()}
        onChange={minimum.set}
        placeholder={t("sales.optional")}
        keyboardType="decimal-pad"
        maxLength={10}
        disabled={busy()}
      />
      <Field
        testID="program-stamp-days"
        label={t("sales.stamps.stampExpiryLabel")}
        value={stampDays()}
        onChange={stampDays.set}
        placeholder={t("sales.rewards.noExpiry")}
        keyboardType="number-pad"
        maxLength={4}
        disabled={busy()}
      />
      <Field
        testID="program-reward-days"
        label={t("sales.stamps.rewardExpiryLabel")}
        value={rewardDays()}
        onChange={rewardDays.set}
        placeholder={t("sales.rewards.noExpiry")}
        keyboardType="number-pad"
        maxLength={4}
        disabled={busy()}
      />
      <Toggle
        testID="program-automatic"
        label={t("sales.stamps.automatic")}
        hint={t("sales.stamps.automaticHint")}
        checked={automatic()}
        onChange={automatic.set}
        disabled={busy()}
      />
      <Message tone="info" text={t("sales.stamps.keepCards")} />
      <If when={failure()}>{(text) => <Message text={text()} />}</If>
      <FormActions
        testID="program-save"
        label={t("sales.save")}
        busy={busy()}
        onSave={() => void save()}
        onCancel={props.onClose}
      />
    </View>
  );
}
