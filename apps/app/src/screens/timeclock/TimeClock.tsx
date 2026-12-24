/**
 * The user's own time record (registro de jornada): whether they are clocked in, one big button
 * to clock in or out, and today's and this week's entries with their totals. Corrections are a
 * manager's job (with an audited reason) and are not made here.
 */
import { ApiError } from "@sob/api-client";
import type { TimeClockEntry, TimeClockPunch } from "@sob/contracts";
import { cleanup, computed, resource, Scroll, signal, Text, View } from "nsh";
import { NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { me, timeZone } from "../../data/workspace";
import { addDays, dateIn, formatDay, formatTime, sentenceCase } from "../../format";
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
} from "../../ui/kit";

/** "4:05" for 245 minutes. */
export function hoursMinutes(minutes: number): string {
  const whole = Math.max(0, Math.floor(minutes));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** The Monday of the week of the salon's `date`. */
function mondayOf(date: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

const PAGE_LIMIT = 10;

/** Every entry of the user's week (the API pages them by 25). */
async function weekEntries(
  query: { from: string; to: string; staffId: string },
  abort?: AbortSignal,
): Promise<TimeClockEntry[]> {
  const api = requireApi();
  const entries: TimeClockEntry[] = [];
  for (let page = 1; page <= PAGE_LIMIT; page++) {
    const result = await api.timeClock.entries({ ...query, page }, abort);
    entries.push(...result.entries);
    if (result.page * result.pageSize >= result.total || result.entries.length === 0) break;
  }
  return entries;
}

export function TimeClock() {
  // The clock moves the open entry's time on screen without asking the API every minute.
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 20_000);
  cleanup(() => clearInterval(timer));

  let fetchedAt = Date.now();
  const status = resource(async ({ signal: abort }) => {
    const result = await requireApi().timeClock.status(abort);
    fetchedAt = Date.now();
    now.set(fetchedAt);
    return result;
  });

  const today = computed(() => dateIn(new Date(now()), timeZone()));
  const week = resource(
    () => {
      const staffId = status()?.staffId ?? me()?.staffId;
      if (!staffId) return undefined;
      return { from: mondayOf(today()), to: today(), staffId };
    },
    (query, { signal: abort }) => weekEntries(query, abort),
  );

  const punching = signal(false);
  const failure = signal<string | null>(null);

  const open = computed(() => status()?.open ?? null);
  const openMinutes = (entry: TimeClockEntry) =>
    Math.max(0, Math.floor((now() - Date.parse(entry.startedAt)) / 60_000));
  /** Today so far: the API's count, plus the minutes the open entry ran since it counted. */
  const todayMinutes = computed(() => {
    const current = status();
    if (!current) return 0;
    const extra = current.open ? Math.floor((now() - fetchedAt) / 60_000) : 0;
    return current.todayMinutes + Math.max(0, extra);
  });

  /** The week's entries by salon day, the latest day first, with each day's minutes. */
  const days = computed(() => {
    const zone = timeZone();
    const byDay = new Map<string, TimeClockEntry[]>();
    for (const entry of week() ?? []) {
      const day = dateIn(new Date(entry.startedAt), zone);
      byDay.set(day, [...(byDay.get(day) ?? []), entry]);
    }
    return [...byDay.entries()]
      .sort(([a], [b]) => (a < b ? 1 : -1))
      .map(([date, entries]) => ({
        date,
        entries: [...entries].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)),
        minutes: entries.reduce((sum, e) => sum + (e.minutes ?? openMinutes(e)), 0),
      }));
  });
  const weekMinutes = computed(() => days().reduce((sum, day) => sum + day.minutes, 0));

  const dayTitle = (date: string) =>
    date === today()
      ? t("timeclock.today")
      : date === addDays(today(), -1)
        ? t("timeclock.yesterday")
        : sentenceCase(formatDay(date, displayLocale()));

  async function refresh() {
    failure.set(null);
    await Promise.all([status.refetch(), week.refetch()]);
  }

  async function punch() {
    const current = status();
    if (!current || punching()) return;
    // Phones and the app's desktops alike: the record says the punch came from the Nileo app.
    const input: TimeClockPunch = { source: "app" };
    punching.set(true);
    failure.set(null);
    try {
      if (current.open) await requireApi().timeClock.clockOut(input);
      else await requireApi().timeClock.clockIn(input);
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      failure.set(punchFailure(error));
    } finally {
      punching.set(false);
      // Either way, show what the record says now (another device may have punched).
      void refresh();
    }
  }

  return (
    <NavPage
      testID="time-clock"
      headerTitle={<PageTitle>{t("timeclock.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
      header={
        <View class="border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">{t("timeclock.title")}</Text>
        </View>
      }
    >
      <Screen>
        <If
          when={status()}
          else={
            <If when={status.error()} else={<Loading />}>
              <ErrorState error={status.error()} onRetry={() => void refresh()} />
            </If>
          }
        >
          {(current) => (
            <If
              when={current().staffId}
              else={
                <EmptyState
                  title={t("timeclock.noProfileTitle")}
                  message={t("timeclock.noProfileMessage")}
                />
              }
            >
              <Scroll
                class="flex-1"
                contentClass="p-4 pb-12"
                refreshing={(status.loading() || week.loading()) && status() !== undefined}
                onRefresh={() => void refresh()}
              >
                <Card class="items-center gap-2 px-5 py-7">
                  <Pill
                    label={open() ? t("timeclock.working") : t("timeclock.notWorking")}
                    tone={open() ? "success" : "neutral"}
                  />
                  <Text
                    testID="time-clock-status"
                    class="text-center text-2xl font-semibold text-foreground"
                    accessibilityLiveRegion="polite"
                  >
                    {open()
                      ? t("timeclock.inSince", {
                          time: formatTime(open()?.startedAt ?? "", displayLocale(), timeZone()),
                        })
                      : t("timeclock.out")}
                  </Text>
                  <Text class="text-center text-base text-muted-foreground">
                    {open()
                      ? t("timeclock.running", {
                          time: hoursMinutes(openMinutes(open() as TimeClockEntry)),
                        })
                      : t("timeclock.todayTotal", { time: hoursMinutes(todayMinutes()) })}
                  </Text>
                  <ActionButton
                    testID="punch"
                    class="mt-4 min-h-16 self-stretch"
                    tone={open() ? "secondary" : "primary"}
                    label={open() ? t("timeclock.clockOut") : t("timeclock.clockIn")}
                    busy={punching()}
                    onPress={() => void punch()}
                  />
                </Card>

                <If when={failure()}>
                  <View
                    class="mt-4 rounded-(--radius-lg) bg-danger-soft p-3"
                    accessibilityLiveRegion="assertive"
                  >
                    <Text class="text-sm text-danger-fg">{failure()}</Text>
                  </View>
                </If>

                <View class="mt-4 flex-row gap-3">
                  <Card class="flex-1 gap-1 p-4">
                    <Text class="text-sm text-muted-foreground">{t("timeclock.today")}</Text>
                    <Text testID="today-total" class="text-2xl font-semibold text-foreground">
                      {hoursMinutes(todayMinutes())}
                    </Text>
                  </Card>
                  <Card class="flex-1 gap-1 p-4">
                    <Text class="text-sm text-muted-foreground">{t("timeclock.thisWeek")}</Text>
                    <Text testID="week-total" class="text-2xl font-semibold text-foreground">
                      {week() ? hoursMinutes(weekMinutes()) : "–"}
                    </Text>
                  </Card>
                </View>

                <If
                  when={week()}
                  else={
                    <If when={week.error()} else={<Loading />}>
                      <Text class="pt-6 text-center text-sm text-danger-fg">
                        {failureText(week.error())}
                      </Text>
                    </If>
                  }
                >
                  <If
                    when={days().length > 0}
                    else={
                      <Text class="pt-8 text-center text-sm text-muted-foreground">
                        {t("timeclock.emptyWeek")}
                      </Text>
                    }
                  >
                    <Each of={days()}>
                      {(day) => (
                        <View>
                          <View class="flex-row items-end justify-between">
                            <SectionTitle>{dayTitle(day().date)}</SectionTitle>
                            <Text class="px-1 pb-2 text-sm font-semibold text-foreground">
                              {hoursMinutes(day().minutes)}
                            </Text>
                          </View>
                          <Card>
                            <Each of={day().entries}>
                              {(entry, index) => (
                                <View>
                                  <If when={index() > 0}>
                                    <Divider />
                                  </If>
                                  <Row
                                    title={t("timeclock.span", {
                                      from: formatTime(
                                        entry().startedAt,
                                        displayLocale(),
                                        timeZone(),
                                      ),
                                      to: entry().endedAt
                                        ? formatTime(
                                            entry().endedAt ?? "",
                                            displayLocale(),
                                            timeZone(),
                                          )
                                        : t("timeclock.now"),
                                    })}
                                    subtitle={
                                      entry().correction
                                        ? t("timeclock.corrected", {
                                            reason: entry().correction ?? "",
                                          })
                                        : (entry().note ?? undefined)
                                    }
                                    trailing={
                                      <If
                                        when={entry().endedAt}
                                        else={
                                          <Pill label={t("timeclock.ongoing")} tone="success" />
                                        }
                                      >
                                        <Text class="text-base font-semibold text-foreground">
                                          {hoursMinutes(entry().minutes ?? 0)}
                                        </Text>
                                      </If>
                                    }
                                  />
                                </View>
                              )}
                            </Each>
                          </Card>
                        </View>
                      )}
                    </Each>
                  </If>
                </If>
                <Text class="pt-6 text-center text-xs text-muted-foreground">
                  {t("timeclock.correctionsHint")}
                </Text>
              </Scroll>
            </If>
          )}
        </If>
      </Screen>
    </NavPage>
  );
}

function punchFailure(error: unknown): string {
  if (error instanceof ApiError && error.code === "invalid_state") {
    if (/24 hours/.test(error.message)) return t("timeclock.tooLong");
    if (/wait a moment/i.test(error.message)) return t("timeclock.tooSoon");
    if (/no professional profile/i.test(error.message)) return t("timeclock.noProfileMessage");
    return t("timeclock.changed");
  }
  return failureText(error);
}
