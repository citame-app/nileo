/**
 * Peak prices: a percentage added to services booked at busy times (Saturday mornings, Friday
 * evenings). Each rule is a weekday, a time range in the salon's zone, the increase and the
 * services it applies to (all of them when none is chosen). Saving sends the version shown.
 */
import type { AdminService, PeakPriceRule } from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { permissions, timeZone } from "../../data/workspace";
import { ActionButton, Card, EmptyState, ErrorState, Loading } from "../../ui/kit";
import {
  Chip,
  centsToInput,
  Field,
  FormFailure,
  isConflict,
  Notice,
  Page,
  parsePrice,
  saveFailure,
  TextField,
  TimeChoice,
  weekdayName,
} from "./shared";

/** Monday 1 … Sunday 7, as peak price rules number them. */
const ISO_WEEK = [1, 2, 3, 4, 5, 6, 7] as const;

interface RuleDraft {
  key: number;
  weekday: number;
  start: string;
  end: string;
  /** The increase in percent, as typed ("10", "12,5"). */
  percent: string;
  serviceIds: string[];
}

const clock = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const minuteOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

let nextKey = 1;
function draftOf(rule: PeakPriceRule): RuleDraft {
  return {
    key: nextKey++,
    weekday: rule.weekday,
    start: clock(rule.startMinute),
    // A rule may end at midnight (1440), which the time choice shows as 24:00.
    end: clock(rule.endMinute),
    percent: centsToInput(rule.increaseBasisPoints),
    serviceIds: [...rule.serviceIds],
  };
}

/** The rule as the API takes it, or null when something in it is not valid. */
export function ruleOf(draft: RuleDraft): PeakPriceRule | null {
  const basisPoints = parsePrice(draft.percent);
  const startMinute = minuteOf(draft.start);
  const endMinute = draft.end === "24:00" ? 1440 : minuteOf(draft.end);
  if (basisPoints === null || basisPoints < 1 || basisPoints > 10_000) return null;
  if (startMinute >= endMinute) return null;
  return {
    weekday: draft.weekday,
    startMinute,
    endMinute,
    increaseBasisPoints: basisPoints,
    serviceIds: draft.serviceIds,
  };
}

export function PeakPrices() {
  const canEdit = () => permissions()?.editCatalog === true;
  const rules = signal<RuleDraft[] | null>(null);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const notice = signal<"saved" | "conflict" | null>(null);
  let resetOnLoad = true;

  const data = resource(
    () => (canEdit() ? 1 : null),
    async () => {
      const client = requireApi();
      const [policy, services] = await Promise.all([
        client.admin.peakPrices.get(),
        client.admin.services.list(),
      ]);
      if (resetOnLoad) {
        resetOnLoad = false;
        rules.set(policy.rules.map(draftOf));
      }
      return { policy, services: services.services };
    },
  );
  const services = computed(() =>
    (data()?.services ?? []).filter(
      (s: AdminService) =>
        s.active || (rules() ?? []).some((rule) => rule.serviceIds.includes(s.id)),
    ),
  );
  const invalid = computed(() => (rules() ?? []).some((rule) => ruleOf(rule) === null));

  const patch = (key: number, changes: Partial<RuleDraft>) => {
    notice.set(null);
    rules.set((rules() ?? []).map((rule) => (rule.key === key ? { ...rule, ...changes } : rule)));
  };

  function add() {
    const last = rules()?.at(-1);
    notice.set(null);
    rules.set([
      ...(rules() ?? []),
      last
        ? { ...last, key: nextKey++, weekday: (last.weekday % 7) + 1 }
        : {
            key: nextKey++,
            weekday: 6,
            start: "10:00",
            end: "14:00",
            percent: "10",
            serviceIds: [],
          },
    ]);
  }

  async function save() {
    const loaded = data();
    const drafts = rules();
    if (!loaded || !drafts || busy()) return;
    const parsed = drafts.map(ruleOf);
    if (parsed.some((rule) => rule === null)) {
      failure.set(t("catalog.peak.invalid"));
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    notice.set(null);
    try {
      await requireApi().admin.peakPrices.save({
        version: loaded.policy.version,
        generation: loaded.policy.generation,
        rules: parsed as PeakPriceRule[],
      });
      Haptics.notification("success");
      notice.set("saved");
      resetOnLoad = true;
      data.refetch();
    } catch (error) {
      Haptics.notification("error");
      if (isConflict(error)) {
        notice.set("conflict");
        resetOnLoad = true;
        data.refetch();
      } else failure.set(saveFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Page testID="catalog-peak-prices" title={t("catalog.peak.title")}>
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <If
          when={!(data.error() && !data())}
          else={<ErrorState error={data.error()} onRetry={data.refetch} />}
        >
          <If when={rules()} else={<Loading />}>
            {(list) => (
              <Scroll
                class="flex-1"
                contentClass="gap-3 p-4 pb-12"
                keyboardShouldPersistTaps="handled"
              >
                <Text class="text-sm text-muted-foreground">
                  {t("catalog.peak.hint", { zone: timeZone() })}
                </Text>
                <If when={list().length === 0}>
                  <Card class="p-4">
                    <Text class="text-sm text-muted-foreground">{t("catalog.peak.empty")}</Text>
                  </Card>
                </If>
                <Each of={list()} key={(rule) => rule.key}>
                  {(rule, index) => (
                    <Card class="gap-4 p-4">
                      <View class="flex-row items-center justify-between">
                        <Text class="text-base font-semibold text-foreground">
                          {t("catalog.peak.rule", { number: index() + 1 })}
                        </Text>
                        <Button
                          testID={`peak-remove-${index()}`}
                          onPress={() => {
                            notice.set(null);
                            rules.set(list().filter((r) => r.key !== rule().key));
                          }}
                          class="min-h-11 items-center justify-center rounded-(--radius-lg) px-3 active:bg-muted"
                        >
                          <Text class="text-sm font-semibold text-danger-fg">
                            {t("catalog.peak.remove")}
                          </Text>
                        </Button>
                      </View>
                      <View class="flex-row flex-wrap gap-2">
                        <Each of={ISO_WEEK}>
                          {(weekday) => (
                            <Chip
                              testID={`peak-${index()}-day-${weekday()}`}
                              label={weekdayName(weekday() % 7).slice(0, 3)}
                              selected={rule().weekday === weekday()}
                              onPress={() => patch(rule().key, { weekday: weekday() })}
                            />
                          )}
                        </Each>
                      </View>
                      <View class="flex-row items-center gap-2">
                        <TimeChoice
                          testID={`peak-${index()}-start`}
                          label={t("catalog.hours.from")}
                          value={rule().start}
                          invalid={rule().start >= rule().end}
                          onChange={(start) => patch(rule().key, { start })}
                        />
                        <Text class="text-base text-muted-foreground">–</Text>
                        <TimeChoice
                          testID={`peak-${index()}-end`}
                          label={t("catalog.hours.to")}
                          value={rule().end}
                          invalid={rule().start >= rule().end}
                          onChange={(end) => patch(rule().key, { end })}
                        />
                      </View>
                      <TextField
                        testID={`peak-${index()}-percent`}
                        label={t("catalog.peak.increase")}
                        value={rule().percent}
                        onChange={(percent) => patch(rule().key, { percent })}
                        keyboardType="decimal-pad"
                        maxLength={6}
                      />
                      <Field
                        label={t("catalog.peak.services")}
                        hint={
                          rule().serviceIds.length === 0 ? t("catalog.peak.allServices") : undefined
                        }
                      >
                        <View class="flex-row flex-wrap gap-2">
                          <Each of={services()}>
                            {(service) => (
                              <Chip
                                label={service().name}
                                selected={rule().serviceIds.includes(service().id)}
                                onPress={() =>
                                  patch(rule().key, {
                                    serviceIds: rule().serviceIds.includes(service().id)
                                      ? rule().serviceIds.filter((id) => id !== service().id)
                                      : [...rule().serviceIds, service().id],
                                  })
                                }
                              />
                            )}
                          </Each>
                        </View>
                      </Field>
                    </Card>
                  )}
                </Each>
                <If when={list().length < 100}>
                  <ActionButton
                    testID="peak-add"
                    tone="secondary"
                    label={t("catalog.peak.add")}
                    onPress={add}
                  />
                </If>
                <If when={notice()}>
                  <Notice
                    tone={notice() === "conflict" ? "warning" : "success"}
                    text={notice() === "conflict" ? t("errors.conflict") : t("catalog.saved")}
                  />
                </If>
                <FormFailure text={invalid() ? t("catalog.peak.invalid") : failure()} />
                <ActionButton
                  testID="peak-save"
                  label={t("catalog.save")}
                  busy={busy()}
                  disabled={invalid()}
                  onPress={() => void save()}
                />
              </Scroll>
            )}
          </If>
        </If>
      </If>
    </Page>
  );
}
