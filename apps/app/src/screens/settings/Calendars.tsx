/**
 * Calendars the team imports (Google, iCloud or any iCal address): their busy times block online
 * booking as read-only time off. The list of professionals, then one professional's calendars:
 * how the last read went, refresh, stop importing, and importing a new one by its address.
 * Linking a professional's appointments in another centre of the chain is done on the web.
 */
import {
  connectExternalCalendarSchema,
  EXTERNAL_CALENDARS_PER_STAFF,
  type ExternalCalendar,
  type ExternalCalendars,
} from "@sob/contracts";
import { computed, resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { formatDateTime } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  Divider,
  EmptyState,
  failureText,
  Pill,
  Row,
  SectionTitle,
} from "../../ui/kit";
import { Banner, Body, confirm, Field, Loaded, type Message, SettingsPage, WebOnly } from "./parts";

export function Calendars() {
  const nav = useNav();
  const staff = resource(async () => (await requireApi().admin.staff.list()).staff);
  const active = computed(() =>
    (staff() ?? [])
      .filter((member) => member.active)
      .sort((a, b) => a.displayName.localeCompare(b.displayName, displayLocale())),
  );

  return (
    <SettingsPage testID="settings-calendars" title={t("settings.calendars.title")}>
      <Loaded value={staff()} error={staff.error()} onRetry={staff.refetch}>
        {() => (
          <Body refreshing={staff.loading()} onRefresh={staff.refetch}>
            <Text class="px-1 text-sm text-muted-foreground">{t("settings.calendars.lead")}</Text>
            <If
              when={active().length > 0}
              else={<EmptyState title={t("settings.calendars.noStaff")} />}
            >
              <Card>
                <Each of={active()}>
                  {(member, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        testID={`calendars-staff-${member().id}`}
                        title={member().displayName}
                        onPress={() =>
                          nav.push({
                            kind: "settings.staffCalendars",
                            staffId: member().id,
                            name: member().displayName,
                          })
                        }
                      />
                    </View>
                  )}
                </Each>
              </Card>
            </If>
          </Body>
        )}
      </Loaded>
    </SettingsPage>
  );
}

function status(calendar: ExternalCalendar): string {
  if (calendar.lastError) return t(`settings.calendars.error.${calendar.lastError}`);
  if (!calendar.lastSyncedAt) return t("settings.calendars.never");
  return t("settings.calendars.synced", {
    when: formatDateTime(calendar.lastSyncedAt, displayLocale(), timeZone()),
    count: calendar.busyCount,
  });
}

/** One professional's imported calendars. */
export function StaffCalendars(props: { staffId: string; name: string }) {
  const list = resource(() => requireApi().externalCalendars.list(props.staffId));
  const busy = signal<string | null>(null);
  const message = signal<Message | null>(null);
  const label = signal("");
  const url = signal("");
  const errors = signal<{ label?: string; url?: string }>({});

  const full = () => (list()?.calendars.length ?? 0) >= EXTERNAL_CALENDARS_PER_STAFF;
  const dirty = () => label().trim() !== "" || url().trim() !== "";

  async function run(key: string, action: () => Promise<ExternalCalendars>, done?: string) {
    if (busy()) return false;
    busy.set(key);
    message.set(null);
    try {
      list.mutate(await action());
      if (done) message.set({ text: done, tone: "success" });
      Haptics.notification("success");
      return true;
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
      return false;
    } finally {
      busy.set(null);
    }
  }

  async function remove(calendar: ExternalCalendar) {
    const ok = await confirm(
      t("settings.calendars.removeTitle", { name: calendar.label }),
      t("settings.calendars.removeMessage"),
      t("settings.calendars.remove"),
    );
    if (!ok) return;
    await run(
      `remove-${calendar.id}`,
      () => requireApi().externalCalendars.remove(props.staffId, calendar.id),
      t("settings.calendars.removed"),
    );
  }

  async function connect() {
    const parsed = connectExternalCalendarSchema.safeParse({ label: label(), url: url() });
    if (!parsed.success) {
      errors.set({
        ...(label().trim() ? {} : { label: t("settings.calendars.labelRequired") }),
        ...(/^(https|webcal):\/\/\S+$/i.test(url().trim())
          ? {}
          : { url: t("settings.calendars.urlInvalid") }),
      });
      message.set({ text: t("settings.checkFields"), tone: "danger" });
      Haptics.notification("error");
      return;
    }
    const ok = await run(
      "connect",
      () => requireApi().externalCalendars.connect(props.staffId, parsed.data),
      t("settings.calendars.connected"),
    );
    if (ok) {
      label.set("");
      url.set("");
    }
  }

  return (
    <SettingsPage testID="settings-staff-calendars" title={props.name} dirty={dirty()}>
      <Loaded value={list()} error={list.error()} onRetry={list.refetch}>
        {(data) => (
          <Body refreshing={list.loading()} onRefresh={list.refetch}>
            <Text class="px-1 text-sm text-muted-foreground">
              {t("settings.calendars.staffLead")}
            </Text>
            <If when={message()}>{(m) => <Banner message={m()} testID="calendars-message" />}</If>
            <If
              when={data().calendars.length > 0}
              else={
                <Text class="px-1 text-sm text-muted-foreground">
                  {t("settings.calendars.empty")}
                </Text>
              }
            >
              <Card>
                <Each of={data().calendars}>
                  {(calendar, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <View testID={`calendar-${calendar().id}`} class="gap-2 px-4 py-3">
                        <View class="flex-row items-center justify-between gap-3">
                          <Text class="shrink text-base font-medium text-foreground">
                            {calendar().label}
                          </Text>
                          <Pill
                            label={
                              calendar().lastError
                                ? t("settings.calendars.failing")
                                : t("settings.calendars.ok")
                            }
                            tone={calendar().lastError ? "danger" : "success"}
                          />
                        </View>
                        <Text class="text-sm text-muted-foreground">
                          {calendar().chainCentreId
                            ? t("settings.calendars.chainRow")
                            : calendar().host}
                        </Text>
                        <Text
                          class={`text-sm ${calendar().lastError ? "text-danger-fg" : "text-muted-foreground"}`}
                        >
                          {status(calendar())}
                        </Text>
                        <If when={calendar().conflicts > 0}>
                          <Text class="text-sm text-warning-fg">
                            {t("settings.calendars.conflicts", { count: calendar().conflicts })}
                          </Text>
                        </If>
                        <If when={data().canManage}>
                          <View class="flex-row gap-2 pt-1">
                            <ActionButton
                              testID={`calendar-refresh-${calendar().id}`}
                              tone="secondary"
                              class="flex-1"
                              label={t("settings.calendars.refresh")}
                              busy={busy() === `refresh-${calendar().id}`}
                              disabled={busy() !== null}
                              onPress={() =>
                                void run(`refresh-${calendar().id}`, () =>
                                  requireApi().externalCalendars.refresh(
                                    props.staffId,
                                    calendar().id,
                                  ),
                                )
                              }
                            />
                            <ActionButton
                              testID={`calendar-remove-${calendar().id}`}
                              tone="danger"
                              class="flex-1"
                              label={t("settings.calendars.remove")}
                              busy={busy() === `remove-${calendar().id}`}
                              disabled={busy() !== null}
                              onPress={() => void remove(calendar())}
                            />
                          </View>
                        </If>
                      </View>
                    </View>
                  )}
                </Each>
              </Card>
            </If>

            <If when={data().canManage}>
              <If
                when={!full()}
                else={
                  <WebOnly
                    text={t("settings.calendars.limit", { count: EXTERNAL_CALENDARS_PER_STAFF })}
                  />
                }
              >
                <View>
                  <SectionTitle>{t("settings.calendars.add")}</SectionTitle>
                  <Card class="gap-4 p-4">
                    <Field
                      testID="calendar-label"
                      label={t("settings.calendars.label")}
                      hint={t("settings.calendars.labelHint")}
                      value={label()}
                      onChange={(value) => {
                        label.set(value);
                        errors.set({});
                      }}
                      error={errors().label}
                      maxLength={60}
                    />
                    <Field
                      testID="calendar-url"
                      label={t("settings.calendars.url")}
                      hint={t("settings.calendars.urlHint")}
                      value={url()}
                      onChange={(value) => {
                        url.set(value);
                        errors.set({});
                      }}
                      error={errors().url}
                      placeholder="https://"
                      keyboardType="url"
                      autoCapitalize="none"
                      maxLength={2000}
                    />
                    <Text class="text-xs text-muted-foreground">
                      {t("settings.calendars.howGoogle")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {t("settings.calendars.howApple")}
                    </Text>
                    <ActionButton
                      testID="calendar-connect"
                      label={t("settings.calendars.connect")}
                      busy={busy() === "connect"}
                      disabled={busy() !== null}
                      onPress={() => void connect()}
                    />
                  </Card>
                </View>
              </If>
              <WebOnly text={t("settings.calendars.chainOnWeb")} />
            </If>
          </Body>
        )}
      </Loaded>
    </SettingsPage>
  );
}
