/**
 * What clients are told and when: the two appointment reminders (salon settings, saved against
 * the reviewed revision) and the ways messages leave the salon, email and WhatsApp.
 */
import { resource, signal, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind } from "../../data/api";
import { useNav } from "../../nav";
import { Card, Divider, failureText, Row, SectionTitle } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { Body, Field, Loaded, type Message, parseWhole, SaveBar, SettingsPage } from "./parts";
import { loadSalonSettings, saveSalonSettings } from "./salon";

type Salon = Awaited<ReturnType<typeof loadSalonSettings>>;

interface Form {
  firstOn: boolean;
  first: string;
  secondOn: boolean;
  second: string;
}

const toForm = (s: Salon): Form => ({
  firstOn: s.reminderFirstLeadMinutes !== null,
  first: String(s.reminderFirstLeadMinutes ?? 1440),
  secondOn: s.reminderSecondLeadMinutes !== null,
  second: String(s.reminderSecondLeadMinutes ?? 120),
});

const LEAD_MIN = 5;
const LEAD_MAX = 60 * 24 * 14;

export function Notifications() {
  const nav = useNav();
  const salon = resource(() => loadSalonSettings());
  const edits = signal<Partial<Form>>({});
  const errors = signal<Partial<Record<"first" | "second", string>>>({});
  const busy = signal(false);
  const message = signal<Message | null>(null);

  const form = (): Form | null => {
    const s = salon();
    return s ? { ...toForm(s), ...edits() } : null;
  };
  const dirty = () => {
    const s = salon();
    const current = form();
    if (!s || !current) return false;
    const initial = toForm(s);
    return (
      current.firstOn !== initial.firstOn ||
      current.secondOn !== initial.secondOn ||
      (current.firstOn && current.first !== initial.first) ||
      (current.secondOn && current.second !== initial.second)
    );
  };

  function set<K extends keyof Form>(key: K, value: Form[K]) {
    edits.set({ ...edits(), [key]: value });
    errors.set({});
    message.set(null);
  }

  function lead(on: boolean, text: string): number | null | undefined {
    if (!on) return null;
    const value = parseWhole(text);
    return value !== null && value >= LEAD_MIN && value <= LEAD_MAX ? value : undefined;
  }

  async function save() {
    const base = salon();
    const current = form();
    if (!base || !current || busy()) return;
    const first = lead(current.firstOn, current.first);
    const second = lead(current.secondOn, current.second);
    if (first === undefined || second === undefined) {
      errors.set({
        ...(first === undefined ? { first: t("settings.notifications.leadInvalid") } : {}),
        ...(second === undefined ? { second: t("settings.notifications.leadInvalid") } : {}),
      });
      message.set({ text: t("settings.checkFields"), tone: "danger" });
      Haptics.notification("error");
      return;
    }
    const changes = {
      ...(first !== base.reminderFirstLeadMinutes ? { reminderFirstLeadMinutes: first } : {}),
      ...(second !== base.reminderSecondLeadMinutes ? { reminderSecondLeadMinutes: second } : {}),
    };
    if (!Object.keys(changes).length) {
      edits.set({});
      return;
    }
    busy.set(true);
    message.set(null);
    try {
      const saved = await saveSalonSettings(base.revision, changes);
      salon.mutate({ ...base, ...saved, generation: base.generation });
      edits.set({});
      message.set({ text: t("settings.saved"), tone: "success" });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
      if (failureKind(error) === "conflict") {
        edits.set({});
        salon.refetch();
      }
    } finally {
      busy.set(false);
    }
  }

  return (
    <SettingsPage
      testID="settings-notifications"
      title={t("settings.notifications.title")}
      dirty={dirty()}
    >
      <Body>
        <View>
          <SectionTitle>{t("settings.notifications.reminders")}</SectionTitle>
          <Loaded value={salon()} error={salon.error()} onRetry={salon.refetch}>
            {() => (
              <View class="gap-3">
                <Card>
                  <Toggle
                    testID="reminder-first-on"
                    label={t("settings.notifications.first")}
                    checked={form()?.firstOn ?? false}
                    onChange={(checked) => set("firstOn", checked)}
                  />
                  <If when={form()?.firstOn}>
                    <View class="px-4 pb-4">
                      <Field
                        testID="reminder-first"
                        label={t("settings.notifications.leadMinutes")}
                        value={form()?.first ?? ""}
                        onChange={(value) => set("first", value)}
                        error={errors().first}
                        hint={t("settings.notifications.leadHint")}
                        keyboardType="number-pad"
                        maxLength={5}
                      />
                    </View>
                  </If>
                  <Divider />
                  <Toggle
                    testID="reminder-second-on"
                    label={t("settings.notifications.second")}
                    checked={form()?.secondOn ?? false}
                    onChange={(checked) => set("secondOn", checked)}
                  />
                  <If when={form()?.secondOn}>
                    <View class="px-4 pb-4">
                      <Field
                        testID="reminder-second"
                        label={t("settings.notifications.leadMinutes")}
                        value={form()?.second ?? ""}
                        onChange={(value) => set("second", value)}
                        error={errors().second}
                        hint={t("settings.notifications.leadHint")}
                        keyboardType="number-pad"
                        maxLength={5}
                      />
                    </View>
                  </If>
                </Card>
                <SaveBar
                  testID="reminders"
                  dirty={dirty()}
                  busy={busy()}
                  message={message()}
                  onSave={() => void save()}
                  onDiscard={() => {
                    edits.set({});
                    errors.set({});
                    message.set(null);
                  }}
                />
              </View>
            )}
          </Loaded>
        </View>

        <View>
          <SectionTitle>{t("settings.notifications.channels")}</SectionTitle>
          <Card>
            <Row
              testID="open-settings-email"
              title={t("settings.email.title")}
              subtitle={t("settings.email.row")}
              onPress={() => nav.push({ kind: "settings.email" })}
            />
            <Divider />
            <Row
              testID="open-settings-whatsapp"
              title={t("settings.whatsapp.title")}
              subtitle={t("settings.whatsapp.row")}
              onPress={() => nav.push({ kind: "settings.whatsapp" })}
            />
          </Card>
        </View>
      </Body>
    </SettingsPage>
  );
}
