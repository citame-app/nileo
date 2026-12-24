/**
 * The salon's profile: its name, contact details, description and weekly opening hours. The
 * name is a salon setting and the rest the business profile; both are saved against the
 * revision shown, so a change made meanwhile elsewhere reloads the page and says so.
 */
import {
  type BusinessProfileChanges,
  businessProfileContentSchema,
  diffOpeningSchedule,
  EMPTY_OPENING_SCHEDULE,
  type OpeningSchedule,
} from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { Card, failureText, SectionTitle } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { ProfileChecklist } from "./ProfileChecklist";
import { Body, Fact, Field, Loaded, type Message, SaveBar, SettingsPage, WebOnly } from "./parts";
import { loadSalonSettings, saveSalonSettings } from "./salon";

type Settings = Awaited<ReturnType<typeof loadSalonSettings>>;

interface Form {
  name: string;
  address: string;
  phone: string;
  email: string;
  website: string;
  instagram: string;
  description: string;
  published: boolean;
  /** Sunday first, as the API keeps them: "10:00-14:00, 16:00-20:00", empty when closed. */
  hours: string[];
}

type TextKey = "address" | "phone" | "email" | "website" | "instagram" | "description";
const TEXT_KEYS: TextKey[] = ["address", "phone", "email", "website", "instagram", "description"];

/** Monday first, as the week reads in Spain. */
const WEEK = [1, 2, 3, 4, 5, 6, 0];

function rangesText(ranges: readonly { startTime: string; endTime: string }[]): string {
  return ranges.map((range) => `${range.startTime}-${range.endTime}`).join(", ");
}

function toForm(settings: Settings): Form {
  const profile = settings.businessProfile;
  const weekly = settings.openingSchedule?.weekly;
  return {
    name: settings.name,
    address: profile?.address ?? "",
    phone: profile?.phone ?? "",
    email: profile?.email ?? "",
    website: profile?.website ?? "",
    instagram: profile?.instagram ?? "",
    description: profile?.description ?? "",
    published: profile?.published ?? false,
    hours: Array.from({ length: 7 }, (_, day) => rangesText(weekly?.[day] ?? [])),
  };
}

const pad = (n: string) => n.padStart(2, "0");

/** "9-14, 16:30-20" → ranges, or null when it cannot be read. */
export function parseHours(text: string): { startTime: string; endTime: string }[] | null {
  const value = text.trim();
  if (!value) return [];
  const ranges: { startTime: string; endTime: string }[] = [];
  for (const part of value.split(/[,;]/)) {
    const match = /^\s*(\d{1,2})(?:[:.](\d{2}))?\s*[-–a]\s*(\d{1,2})(?:[:.](\d{2}))?\s*$/.exec(
      part,
    );
    if (!match) return null;
    const [, h1 = "", m1 = "00", h2 = "", m2 = "00"] = match;
    if (Number(h1) > 23 || Number(h2) > 23 || Number(m1) > 59 || Number(m2) > 59) return null;
    const range = { startTime: `${pad(h1)}:${m1}`, endTime: `${pad(h2)}:${m2}` };
    if (range.startTime >= range.endTime) return null;
    ranges.push(range);
  }
  ranges.sort((a, b) => a.startTime.localeCompare(b.startTime));
  for (let i = 1; i < ranges.length; i++)
    if (
      (ranges[i] as { startTime: string }).startTime <
      (ranges[i - 1] as { endTime: string }).endTime
    )
      return null;
  return ranges.length > 8 ? null : ranges;
}

function weekdayName(day: number, locale: string): string {
  // 2023-01-01 was a Sunday.
  const name = new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday: "long" }).format(
    new Date(Date.UTC(2023, 0, 1 + day)),
  );
  return name.charAt(0).toLocaleUpperCase() + name.slice(1);
}

type Errors = Partial<Record<keyof Form | `hours${number}`, string>>;

/** The changes to send, or what is wrong with the form. */
function changesFrom(
  base: Settings,
  form: Form,
): { name?: string; profile?: BusinessProfileChanges; errors: Errors } {
  const initial = toForm(base);
  const errors: Errors = {};
  const result: { name?: string; profile?: BusinessProfileChanges; errors: Errors } = { errors };

  const name = form.name.trim();
  if (name !== initial.name) {
    if (!name || name.length > 120) errors.name = t("settings.profile.nameInvalid");
    else result.name = name;
  }

  const profile: BusinessProfileChanges = {};
  for (const key of TEXT_KEYS) {
    if (form[key] === initial[key]) continue;
    const value = form[key].trim() || null;
    const parsed = businessProfileContentSchema.shape[key].safeParse(value);
    if (!parsed.success) errors[key] = t(`settings.profile.${key}Invalid`);
    else Object.assign(profile, { [key]: parsed.data });
  }
  if (form.published !== initial.published) profile.published = form.published;

  if (form.hours.some((text, day) => text !== initial.hours[day])) {
    const current: OpeningSchedule = base.openingSchedule ?? EMPTY_OPENING_SCHEDULE;
    const weekly = form.hours.map((text, day) => {
      const ranges = parseHours(text);
      if (!ranges) errors[`hours${day}`] = t("settings.profile.hoursInvalid");
      return ranges ?? [];
    });
    const edits = diffOpeningSchedule(current, { ...current, weekly });
    if (edits) profile.openingScheduleEdits = edits;
  }
  if (Object.keys(profile).length) result.profile = profile;
  return result;
}

export function Profile() {
  const settings = resource(() => loadSalonSettings());
  const edits = signal<Partial<Form>>({});
  const errors = signal<Errors>({});
  const busy = signal(false);
  const message = signal<Message | null>(null);

  const form = (): Form | null => {
    const data = settings();
    return data ? { ...toForm(data), ...edits() } : null;
  };
  const dirty = () => {
    const data = settings();
    const current = form();
    return !!data && !!current && JSON.stringify(current) !== JSON.stringify(toForm(data));
  };

  function set<K extends keyof Form>(key: K, value: Form[K]) {
    edits.set({ ...edits(), [key]: value });
    errors.set({});
    message.set(null);
  }

  function setHours(day: number, text: string) {
    const hours = [...(form()?.hours ?? [])];
    hours[day] = text;
    set("hours", hours);
  }

  function discard() {
    edits.set({});
    errors.set({});
    message.set(null);
  }

  async function save() {
    const base = settings();
    const current = form();
    if (!base || !current || busy()) return;
    const { name, profile, errors: found } = changesFrom(base, current);
    if (Object.keys(found).length) {
      errors.set(found);
      message.set({ text: t("settings.checkFields"), tone: "danger" });
      Haptics.notification("error");
      return;
    }
    if (name === undefined && !profile) {
      discard();
      return;
    }
    busy.set(true);
    message.set(null);
    try {
      let revision = base.revision;
      let saved: Settings = base;
      if (name !== undefined) {
        const result = await saveSalonSettings(revision, { name });
        revision = result.revision;
        saved = { ...base, ...result, generation: base.generation };
      }
      if (profile) {
        saved = await requireApi().admin.settings.saveProfile({
          generation: base.generation,
          expectedRevision: revision,
          changes: profile,
        });
      }
      settings.mutate(saved);
      edits.set({});
      message.set({ text: t("settings.saved"), tone: "success" });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
      if (failureKind(error) === "conflict") {
        edits.set({});
        settings.refetch();
      }
    } finally {
      busy.set(false);
    }
  }

  return (
    <SettingsPage testID="settings-profile" title={t("settings.profile.title")} dirty={dirty()}>
      <Loaded value={settings()} error={settings.error()} onRetry={settings.refetch}>
        {(data) => (
          <Body>
            <ProfileChecklist />
            <View>
              <SectionTitle>{t("settings.profile.salon")}</SectionTitle>
              <Card class="gap-4 p-4">
                <Field
                  testID="profile-name"
                  label={t("settings.profile.name")}
                  value={form()?.name ?? ""}
                  onChange={(value) => set("name", value)}
                  error={errors().name}
                  autoCapitalize="words"
                  maxLength={120}
                />
              </Card>
              <Card class="mt-3">
                <Fact
                  label={t("settings.profile.timezone")}
                  value={data().timezone.replaceAll("_", " ")}
                  testID="profile-timezone"
                />
              </Card>
              <Text class="px-1 pt-1.5 text-xs text-muted-foreground">
                {t("settings.profile.timezoneHint")}
              </Text>
            </View>

            <View>
              <SectionTitle>{t("settings.profile.contact")}</SectionTitle>
              <Card class="gap-4 p-4">
                <Field
                  testID="profile-address"
                  label={t("settings.profile.address")}
                  value={form()?.address ?? ""}
                  onChange={(value) => set("address", value)}
                  error={errors().address}
                  maxLength={240}
                />
                <Field
                  testID="profile-phone"
                  label={t("settings.profile.phone")}
                  value={form()?.phone ?? ""}
                  onChange={(value) => set("phone", value)}
                  error={errors().phone}
                  keyboardType="phone-pad"
                  maxLength={32}
                />
                <Field
                  testID="profile-email"
                  label={t("settings.profile.email")}
                  value={form()?.email ?? ""}
                  onChange={(value) => set("email", value)}
                  error={errors().email}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  maxLength={254}
                />
                <Field
                  testID="profile-website"
                  label={t("settings.profile.website")}
                  value={form()?.website ?? ""}
                  onChange={(value) => set("website", value)}
                  error={errors().website}
                  placeholder="https://"
                  keyboardType="url"
                  autoCapitalize="none"
                  maxLength={500}
                />
                <Field
                  testID="profile-instagram"
                  label={t("settings.profile.instagram")}
                  value={form()?.instagram ?? ""}
                  onChange={(value) => set("instagram", value)}
                  error={errors().instagram}
                  placeholder="https://instagram.com/…"
                  keyboardType="url"
                  autoCapitalize="none"
                  maxLength={500}
                />
                <Field
                  testID="profile-description"
                  label={t("settings.profile.description")}
                  value={form()?.description ?? ""}
                  onChange={(value) => set("description", value)}
                  error={errors().description}
                  multiline
                  maxLength={2000}
                />
              </Card>
              <Card class="mt-3">
                <Toggle
                  testID="profile-published"
                  label={t("settings.profile.published")}
                  hint={t("settings.profile.publishedHint")}
                  checked={form()?.published ?? false}
                  onChange={(checked) => set("published", checked)}
                />
              </Card>
            </View>

            <View>
              <SectionTitle>{t("settings.profile.hours")}</SectionTitle>
              <Card class="gap-4 p-4">
                <Text class="text-sm text-muted-foreground">{t("settings.profile.hoursHint")}</Text>
                <Each of={WEEK}>
                  {(day) => (
                    <Field
                      testID={`profile-hours-${day()}`}
                      label={weekdayName(day(), displayLocale())}
                      value={form()?.hours[day()] ?? ""}
                      onChange={(value) => setHours(day(), value)}
                      error={errors()[`hours${day()}`]}
                      placeholder={t("settings.profile.closed")}
                      keyboardType="numbers-and-punctuation"
                      maxLength={120}
                    />
                  )}
                </Each>
              </Card>
              <If when={(data().openingSchedule?.exceptions.length ?? 0) > 0}>
                <View class="pt-2">
                  <WebOnly
                    text={t("settings.profile.exceptions", {
                      count: data().openingSchedule?.exceptions.length ?? 0,
                    })}
                  />
                </View>
              </If>
            </View>

            <WebOnly text={t("settings.profile.imagesOnWeb")} />

            <SaveBar
              testID="profile"
              dirty={dirty()}
              busy={busy()}
              message={message()}
              onSave={() => void save()}
              onDiscard={discard}
            />
          </Body>
        )}
      </Loaded>
    </SettingsPage>
  );
}
