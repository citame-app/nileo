/**
 * How clients book: the online booking switch and its limits (salon settings, saved against the
 * reviewed revision) and the deposit and cancellation policy (saved against its version). Each
 * part saves on its own; a change made meanwhile elsewhere reloads that part and says so.
 */
import {
  type BookingPolicy,
  bookingPolicyInputSchema,
  type ReviewedBookingPolicy,
  SLOT_GRANULARITIES,
} from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { Card, Divider, failureText, SectionTitle, Segmented } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { Chip } from "../booking/parts";
import {
  Body,
  Field,
  hundredthsText,
  Loaded,
  type Message,
  parseHundredths,
  parseWhole,
  SaveBar,
  SettingsPage,
} from "./parts";
import { loadSalonSettings, saveSalonSettings } from "./salon";

type Salon = Awaited<ReturnType<typeof loadSalonSettings>>;

interface RulesForm {
  online: boolean;
  granularity: number;
  notice: string;
  daysAhead: string;
  approval: boolean;
  approvalExpiry: string;
  avoidGaps: boolean;
  reschedule: string;
}

const rulesForm = (s: Salon): RulesForm => ({
  online: s.onlineBookingEnabled,
  granularity: s.slotGranularityMinutes,
  notice: String(s.minNoticeMinutes),
  daysAhead: String(s.maxDaysAhead),
  approval: s.onlineApprovalRequired ?? false,
  approvalExpiry: s.onlineApprovalExpiryHours?.toString() ?? "",
  avoidGaps: s.avoidBookingGaps ?? false,
  reschedule: s.clientRescheduleMinHours?.toString() ?? "",
});

/** Empty means "no limit"; otherwise whole hours from 1 to `max`. Undefined when invalid. */
export function optionalHours(text: string, max: number): number | null | undefined {
  if (!text.trim()) return null;
  const value = parseWhole(text);
  return value !== null && value >= 1 && value <= max ? value : undefined;
}

interface PolicyForm {
  enabled: boolean;
  kind: BookingPolicy["depositKind"];
  value: string;
  hold: string;
  window: string;
  late: string;
  noShow: string;
  trusted: boolean;
  /** Completed visits that make a client trusted on their own; empty = manual only. */
  trustedAfter: string;
}

export const policyForm = (p: BookingPolicy): PolicyForm => ({
  enabled: p.enabled,
  kind: p.depositKind,
  value: hundredthsText(p.depositValue),
  hold: String(p.holdMinutes),
  window: String(p.cancellationWindowMinutes),
  late: hundredthsText(p.lateCancellationBasisPoints),
  noShow: hundredthsText(p.noShowBasisPoints),
  trusted: p.trustedExempt,
  trustedAfter: p.trustedAfterCompleted ? String(p.trustedAfterCompleted) : "",
});

/** "1440" minutes → "24 h", "90" → "1 h 30 min". */
function duration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return t("settings.minutes", { count: rest });
  return rest
    ? t("settings.hoursMinutes", { hours, minutes: rest })
    : t("settings.hours", { count: hours });
}

const same = <T,>(a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);

export function Booking() {
  const salon = resource(() => loadSalonSettings());
  const policy = resource(() => requireApi().bookingPolicy.admin());

  const rulesEdits = signal<Partial<RulesForm>>({});
  const rulesErrors = signal<Partial<Record<keyof RulesForm, string>>>({});
  const rulesBusy = signal(false);
  const rulesMessage = signal<Message | null>(null);

  const policyEdits = signal<Partial<PolicyForm>>({});
  const policyErrors = signal<Partial<Record<keyof PolicyForm, string>>>({});
  const policyBusy = signal(false);
  const policyMessage = signal<Message | null>(null);

  const rules = (): RulesForm | null => {
    const s = salon();
    return s ? { ...rulesForm(s), ...rulesEdits() } : null;
  };
  const rulesDirty = () => {
    const s = salon();
    return !!s && !same(rules(), rulesForm(s));
  };
  const terms = (): PolicyForm | null => {
    const p = policy();
    return p ? { ...policyForm(p.policy), ...policyEdits() } : null;
  };
  const policyDirty = () => {
    const p = policy();
    return !!p && !same(terms(), policyForm(p.policy));
  };

  function setRule<K extends keyof RulesForm>(key: K, value: RulesForm[K]) {
    rulesEdits.set({ ...rulesEdits(), [key]: value });
    rulesErrors.set({});
    rulesMessage.set(null);
  }
  function setTerm<K extends keyof PolicyForm>(key: K, value: PolicyForm[K]) {
    policyEdits.set({ ...policyEdits(), [key]: value });
    policyErrors.set({});
    policyMessage.set(null);
  }

  async function saveRules() {
    const base = salon();
    const form = rules();
    if (!base || !form || rulesBusy()) return;
    const errors: Partial<Record<keyof RulesForm, string>> = {};
    const notice = parseWhole(form.notice);
    if (notice === null || notice > 60 * 24 * 30)
      errors.notice = t("settings.booking.noticeInvalid");
    const days = parseWhole(form.daysAhead);
    if (days === null || days < 1 || days > 365)
      errors.daysAhead = t("settings.booking.daysInvalid");
    const expiry = optionalHours(form.approvalExpiry, 168);
    if (expiry === undefined) errors.approvalExpiry = t("settings.booking.expiryInvalid");
    const reschedule = optionalHours(form.reschedule, 720);
    if (reschedule === undefined) errors.reschedule = t("settings.booking.rescheduleInvalid");
    if (
      Object.keys(errors).length ||
      notice === null ||
      days === null ||
      expiry === undefined ||
      reschedule === undefined
    ) {
      rulesErrors.set(errors);
      rulesMessage.set({ text: t("settings.checkFields"), tone: "danger" });
      Haptics.notification("error");
      return;
    }
    const initial = rulesForm(base);
    const changes = {
      ...(form.online !== initial.online ? { onlineBookingEnabled: form.online } : {}),
      ...(form.granularity !== initial.granularity
        ? { slotGranularityMinutes: form.granularity }
        : {}),
      ...(notice !== base.minNoticeMinutes ? { minNoticeMinutes: notice } : {}),
      ...(days !== base.maxDaysAhead ? { maxDaysAhead: days } : {}),
      ...(form.approval !== initial.approval ? { onlineApprovalRequired: form.approval } : {}),
      ...(expiry !== (base.onlineApprovalExpiryHours ?? null)
        ? { onlineApprovalExpiryHours: expiry }
        : {}),
      ...(form.avoidGaps !== initial.avoidGaps ? { avoidBookingGaps: form.avoidGaps } : {}),
      ...(reschedule !== (base.clientRescheduleMinHours ?? null)
        ? { clientRescheduleMinHours: reschedule }
        : {}),
    };
    if (!Object.keys(changes).length) {
      rulesEdits.set({});
      return;
    }
    rulesBusy.set(true);
    rulesMessage.set(null);
    try {
      const saved = await saveSalonSettings(base.revision, changes);
      salon.mutate({ ...base, ...saved, generation: base.generation });
      rulesEdits.set({});
      rulesMessage.set({ text: t("settings.saved"), tone: "success" });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      rulesMessage.set({ text: failureText(error), tone: "danger" });
      if (failureKind(error) === "conflict") {
        rulesEdits.set({});
        salon.refetch();
      }
    } finally {
      rulesBusy.set(false);
    }
  }

  async function savePolicy() {
    const base = policy();
    const form = terms();
    if (!base || !form || policyBusy()) return;
    const errors: Partial<Record<keyof PolicyForm, string>> = {};
    const value = parseHundredths(form.value);
    if (value === null || value < 1 || (form.kind === "percent" && value > 10_000))
      errors.value = t(
        form.kind === "percent"
          ? "settings.policy.percentInvalid"
          : "settings.policy.amountInvalid",
      );
    const hold = parseWhole(form.hold);
    if (hold === null || hold < 5 || hold > 60) errors.hold = t("settings.policy.holdInvalid");
    const window = parseWhole(form.window);
    if (window === null || window > 43_200) errors.window = t("settings.policy.windowInvalid");
    const late = parseHundredths(form.late);
    if (late === null || late > 10_000) errors.late = t("settings.policy.percentInvalid");
    const noShow = parseHundredths(form.noShow);
    if (noShow === null || noShow > 10_000) errors.noShow = t("settings.policy.percentInvalid");
    const trustedAfter = form.trustedAfter.trim() ? parseWhole(form.trustedAfter) : null;
    if (form.trustedAfter.trim() && (!trustedAfter || trustedAfter > 1000))
      errors.trustedAfter = t("settings.policy.trustedAfterInvalid");
    const input = {
      enabled: form.enabled,
      depositKind: form.kind,
      depositValue: value ?? 0,
      holdMinutes: hold ?? 0,
      cancellationWindowMinutes: window ?? 0,
      lateCancellationBasisPoints: late ?? 0,
      noShowBasisPoints: noShow ?? 0,
      trustedExempt: form.trusted,
      // The saved terms replace the previous ones, so the automatic rule is always sent.
      ...(trustedAfter ? { trustedAfterCompleted: trustedAfter } : {}),
      version: base.policy.version,
    };
    const parsed = bookingPolicyInputSchema.safeParse(input);
    if (Object.keys(errors).length || !parsed.success) {
      policyErrors.set(errors);
      policyMessage.set({ text: t("settings.checkFields"), tone: "danger" });
      Haptics.notification("error");
      return;
    }
    policyBusy.set(true);
    policyMessage.set(null);
    try {
      const saved: ReviewedBookingPolicy = await requireApi().bookingPolicy.save({
        generation: base.generation,
        policy: parsed.data,
      });
      policy.mutate(saved);
      policyEdits.set({});
      policyMessage.set({ text: t("settings.saved"), tone: "success" });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      policyMessage.set({ text: failureText(error), tone: "danger" });
      if (failureKind(error) === "conflict") {
        policyEdits.set({});
        policy.refetch();
      }
    } finally {
      policyBusy.set(false);
    }
  }

  const minutesHint = (text: string, base: string) => {
    const value = parseWhole(text);
    return value === null ? base : `${base} (${duration(value)})`;
  };

  return (
    <SettingsPage
      testID="settings-booking"
      title={t("settings.booking.title")}
      dirty={rulesDirty() || policyDirty()}
    >
      <Body>
        <View>
          <SectionTitle>{t("settings.booking.online")}</SectionTitle>
          <Loaded value={salon()} error={salon.error()} onRetry={salon.refetch}>
            {() => (
              <View class="gap-3">
                <Card>
                  <Toggle
                    testID="booking-online"
                    label={t("settings.booking.onlineEnabled")}
                    hint={t("settings.booking.onlineHint")}
                    checked={rules()?.online ?? true}
                    onChange={(checked) => setRule("online", checked)}
                  />
                </Card>
                <Card class="gap-4 p-4">
                  <View class="gap-2">
                    <Text class="text-sm font-medium text-foreground">
                      {t("settings.booking.granularity")}
                    </Text>
                    <View class="flex-row flex-wrap gap-2">
                      <Each of={SLOT_GRANULARITIES}>
                        {(minutes) => (
                          <Chip
                            testID={`booking-granularity-${minutes()}`}
                            selected={rules()?.granularity === minutes()}
                            onPress={() => setRule("granularity", minutes())}
                          >
                            <Text
                              class={`text-sm font-medium ${
                                rules()?.granularity === minutes()
                                  ? "text-primary-foreground"
                                  : "text-foreground"
                              }`}
                            >
                              {t("settings.minutes", { count: minutes() })}
                            </Text>
                          </Chip>
                        )}
                      </Each>
                    </View>
                    <Text class="text-xs text-muted-foreground">
                      {t("settings.booking.granularityHint")}
                    </Text>
                  </View>
                  <Field
                    testID="booking-notice"
                    label={t("settings.booking.notice")}
                    value={rules()?.notice ?? ""}
                    onChange={(value) => setRule("notice", value)}
                    error={rulesErrors().notice}
                    hint={minutesHint(rules()?.notice ?? "", t("settings.booking.noticeHint"))}
                    keyboardType="number-pad"
                    maxLength={5}
                  />
                  <Field
                    testID="booking-days"
                    label={t("settings.booking.daysAhead")}
                    value={rules()?.daysAhead ?? ""}
                    onChange={(value) => setRule("daysAhead", value)}
                    error={rulesErrors().daysAhead}
                    hint={t("settings.booking.daysHint")}
                    keyboardType="number-pad"
                    maxLength={3}
                  />
                </Card>
                <Card>
                  <Toggle
                    testID="booking-approval"
                    label={t("settings.booking.approval")}
                    hint={t("settings.booking.approvalHint")}
                    checked={rules()?.approval ?? false}
                    onChange={(checked) => setRule("approval", checked)}
                  />
                  <Divider />
                  <Toggle
                    testID="booking-gaps"
                    label={t("settings.booking.gaps")}
                    hint={t("settings.booking.gapsHint")}
                    checked={rules()?.avoidGaps ?? false}
                    onChange={(checked) => setRule("avoidGaps", checked)}
                  />
                </Card>
                <Card class="gap-4 p-4">
                  <If when={rules()?.approval}>
                    <Field
                      testID="booking-approval-expiry"
                      label={t("settings.booking.expiry")}
                      value={rules()?.approvalExpiry ?? ""}
                      onChange={(value) => setRule("approvalExpiry", value)}
                      error={rulesErrors().approvalExpiry}
                      hint={t("settings.booking.expiryHint")}
                      keyboardType="number-pad"
                      maxLength={3}
                    />
                  </If>
                  <Field
                    testID="booking-reschedule"
                    label={t("settings.booking.reschedule")}
                    value={rules()?.reschedule ?? ""}
                    onChange={(value) => setRule("reschedule", value)}
                    error={rulesErrors().reschedule}
                    hint={t("settings.booking.rescheduleHint")}
                    keyboardType="number-pad"
                    maxLength={3}
                  />
                </Card>
                <SaveBar
                  testID="booking-rules"
                  dirty={rulesDirty()}
                  busy={rulesBusy()}
                  message={rulesMessage()}
                  onSave={() => void saveRules()}
                  onDiscard={() => {
                    rulesEdits.set({});
                    rulesErrors.set({});
                    rulesMessage.set(null);
                  }}
                />
              </View>
            )}
          </Loaded>
        </View>

        <View>
          <SectionTitle>{t("settings.policy.title")}</SectionTitle>
          <Loaded value={policy()} error={policy.error()} onRetry={policy.refetch}>
            {() => (
              <View class="gap-3">
                <Text class="px-1 text-sm text-muted-foreground">{t("settings.policy.help")}</Text>
                <Card>
                  <Toggle
                    testID="policy-enabled"
                    label={t("settings.policy.enabled")}
                    checked={terms()?.enabled ?? false}
                    onChange={(checked) => setTerm("enabled", checked)}
                  />
                  <Divider />
                  <Toggle
                    testID="policy-trusted"
                    label={t("settings.policy.trusted")}
                    hint={t("settings.policy.trustedHint")}
                    checked={terms()?.trusted ?? false}
                    onChange={(checked) => setTerm("trusted", checked)}
                  />
                  <If when={terms()?.trusted}>
                    <View class="px-4 pb-4">
                      <Field
                        testID="policy-trusted-after"
                        label={t("settings.policy.trustedAfter")}
                        hint={t("settings.policy.trustedAfterHint")}
                        value={terms()?.trustedAfter ?? ""}
                        onChange={(value) => setTerm("trustedAfter", value)}
                        error={policyErrors().trustedAfter}
                        placeholder={t("settings.policy.trustedAfterPlaceholder")}
                        keyboardType="number-pad"
                        maxLength={4}
                      />
                    </View>
                  </If>
                </Card>
                <Card class="gap-4 p-4">
                  <View class="gap-2">
                    <Text class="text-sm font-medium text-foreground">
                      {t("settings.policy.kind")}
                    </Text>
                    <Segmented<BookingPolicy["depositKind"]>
                      options={[
                        { value: "percent", label: t("settings.policy.percent") },
                        { value: "fixed", label: t("settings.policy.fixed") },
                      ]}
                      value={terms()?.kind ?? "percent"}
                      onChange={(kind) => setTerm("kind", kind)}
                    />
                  </View>
                  <Field
                    testID="policy-value"
                    label={
                      terms()?.kind === "fixed"
                        ? t("settings.policy.amount")
                        : t("settings.policy.percentValue")
                    }
                    value={terms()?.value ?? ""}
                    onChange={(value) => setTerm("value", value)}
                    error={policyErrors().value}
                    keyboardType="decimal-pad"
                    maxLength={12}
                  />
                  <Field
                    testID="policy-hold"
                    label={t("settings.policy.hold")}
                    value={terms()?.hold ?? ""}
                    onChange={(value) => setTerm("hold", value)}
                    error={policyErrors().hold}
                    hint={t("settings.policy.holdHint")}
                    keyboardType="number-pad"
                    maxLength={2}
                  />
                  <Field
                    testID="policy-window"
                    label={t("settings.policy.window")}
                    value={terms()?.window ?? ""}
                    onChange={(value) => setTerm("window", value)}
                    error={policyErrors().window}
                    hint={minutesHint(terms()?.window ?? "", t("settings.policy.windowHint"))}
                    keyboardType="number-pad"
                    maxLength={5}
                  />
                  <Field
                    testID="policy-late"
                    label={t("settings.policy.late")}
                    value={terms()?.late ?? ""}
                    onChange={(value) => setTerm("late", value)}
                    error={policyErrors().late}
                    keyboardType="decimal-pad"
                    maxLength={6}
                  />
                  <Field
                    testID="policy-no-show"
                    label={t("settings.policy.noShow")}
                    value={terms()?.noShow ?? ""}
                    onChange={(value) => setTerm("noShow", value)}
                    error={policyErrors().noShow}
                    keyboardType="decimal-pad"
                    maxLength={6}
                  />
                </Card>
                <SaveBar
                  testID="policy"
                  dirty={policyDirty()}
                  busy={policyBusy()}
                  message={policyMessage()}
                  onSave={() => void savePolicy()}
                  onDiscard={() => {
                    policyEdits.set({});
                    policyErrors.set({});
                    policyMessage.set(null);
                  }}
                />
              </View>
            )}
          </Loaded>
        </View>
      </Body>
    </SettingsPage>
  );
}
