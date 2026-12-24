/**
 * The client's care sheet on their page: skin and hair (for light treatments), general
 * precautions, marks on the body to mind, and the IPL sessions done. A professional adds a session
 * from the phone after doing it; the body map and the profile are edited on the web or the desktop.
 */
import {
  BODY_REGIONS,
  type BodyRegion,
  type ClientCareResponse,
  type HairColor,
  IPL_REACTIONS,
  type IplReaction,
  type IplSessionInput,
} from "@sob/contracts";
import { computed, type JSX, resource, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { dateIn, formatDay, sentenceCase } from "../../format";
import {
  ActionButton,
  Card,
  Divider,
  ErrorState,
  failureText,
  Loading,
  Pill,
  Row,
  SectionTitle,
} from "../../ui/kit";

const ROMAN = ["I", "II", "III", "IV", "V", "VI"];

/** "12,5" or "12.5" as 12.5; `null` for empty text and `undefined` for anything else. */
export function parseDecimal(text: string): number | null | undefined {
  const value = text.trim().replace(",", ".");
  if (!value) return null;
  if (!/^\d+(\.\d+)?$/.test(value)) return undefined;
  return Number(value);
}

/** "dd/mm/aaaa" as the salon's `YYYY-MM-DD`; `undefined` when it is not a real day. */
export function parseDate(text: string): string | undefined {
  const match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text.trim());
  if (!match) return undefined;
  const [day, month, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The salon's `YYYY-MM-DD` as "dd/mm/aaaa". */
export function dateText(date: string): string {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year}`;
}

export const regionLabel = (region: BodyRegion) => t(`clients.care.region.${region}`);
const reactionLabel = (reaction: IplReaction) => t(`clients.care.reaction.${reaction}`);
const hairLabel = (color: HairColor | null) =>
  color ? t(`clients.care.hairColor.${color}`) : t("clients.care.unknown");

/** What the session form gathered, checked; a string says what is wrong. */
export function sessionInput(values: {
  performedOn: string;
  region: BodyRegion | null;
  reaction: IplReaction;
  fluence: string;
  filterNm: string;
  shots: string;
  notes: string;
}): IplSessionInput | string {
  const performedOn = parseDate(values.performedOn);
  if (!performedOn) return t("clients.care.dateInvalid");
  if (!values.region) return t("clients.care.regionRequired");
  const fluence = parseDecimal(values.fluence);
  if (fluence === undefined || (fluence !== null && (fluence < 0.1 || fluence > 60)))
    return t("clients.care.fluenceInvalid");
  const filter = parseDecimal(values.filterNm);
  if (
    filter === undefined ||
    (filter !== null && (!Number.isInteger(filter) || filter < 400 || filter > 1200))
  )
    return t("clients.care.filterInvalid");
  const shots = parseDecimal(values.shots);
  if (shots === undefined || (shots !== null && (!Number.isInteger(shots) || shots > 20000)))
    return t("clients.care.shotsInvalid");
  return {
    appointmentId: null,
    performedOn,
    region: values.region,
    fitzpatrick: null,
    hairColor: null,
    filterNm: filter,
    fluence,
    pulseMs: null,
    shots,
    reaction: values.reaction,
    nextWeeks: null,
    notes: values.notes.trim(),
    expectedUpdatedAt: null,
  };
}

export function CareSection(props: { clientId: string }) {
  const care = resource(
    () => props.clientId,
    (id) => requireApi().admin.clients.care(id),
  );
  const adding = signal(false);
  const sessions = computed(() =>
    [...(care()?.sessions ?? [])].sort((a, b) => b.performedOn.localeCompare(a.performedOn)),
  );

  return (
    <View>
      <SectionTitle>{t("clients.care.title")}</SectionTitle>
      <If
        when={care()}
        else={
          <Card>
            <If when={care.error()} else={<Loading />}>
              <ErrorState error={care.error()} onRetry={() => void care.refetch()} />
            </If>
          </Card>
        }
      >
        {(loaded) => (
          <View class="gap-3">
            <Card>
              <Row
                title={t("clients.care.skin")}
                trailing={
                  <Text class="text-base text-foreground">
                    {ROMAN[(loaded().profile.fitzpatrick ?? 0) - 1] ?? t("clients.care.unknown")}
                  </Text>
                }
              />
              <Divider />
              <Row
                title={t("clients.care.hair")}
                trailing={
                  <Text class="text-base text-foreground">
                    {hairLabel(loaded().profile.hairColor)}
                  </Text>
                }
              />
            </Card>
            <If when={loaded().profile.alerts.trim()}>
              <View class="gap-1 rounded-(--radius-lg) bg-warning-soft p-3">
                <Text class="text-xs font-semibold text-warning-fg">
                  {t("clients.care.alerts")}
                </Text>
                <Text testID="care-alerts" class="text-base text-warning-fg">
                  {loaded().profile.alerts}
                </Text>
              </View>
            </If>
            <If when={loaded().marks.length > 0}>
              <Card>
                <Each of={loaded().marks}>
                  {(mark, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        title={mark().label}
                        subtitle={[
                          t(`clients.care.mark.${mark().kind}`),
                          regionLabel(mark().region),
                          mark().note,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        trailing={
                          mark().avoidIpl ? (
                            <Pill label={t("clients.care.avoidIpl")} tone="warning" />
                          ) : undefined
                        }
                      />
                    </View>
                  )}
                </Each>
              </Card>
            </If>

            <Text class="px-1 pt-2 text-sm font-semibold text-foreground">
              {t("clients.care.sessions")}
            </Text>
            <Card>
              <If when={sessions().length > 0} else={<Row title={t("clients.care.noSessions")} />}>
                <Each of={sessions()}>
                  {(session, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        title={`${sentenceCase(formatDay(session().performedOn, displayLocale()))} · ${regionLabel(session().region)}`}
                        subtitle={[
                          session().fluence !== null
                            ? t("clients.care.fluenceValue", {
                                value: new Intl.NumberFormat(displayLocale()).format(
                                  session().fluence ?? 0,
                                ),
                              })
                            : "",
                          session().filterNm !== null
                            ? t("clients.care.filterValue", { value: session().filterNm ?? 0 })
                            : "",
                          reactionLabel(session().reaction),
                          session().notes,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      />
                    </View>
                  )}
                </Each>
              </If>
            </Card>
            <If when={loaded().canEdit}>
              <ActionButton
                testID="care-add-session"
                tone="secondary"
                label={t("clients.care.addSession")}
                onPress={() => adding.set(true)}
              />
            </If>
            <SessionSheet
              open={adding()}
              clientId={props.clientId}
              onClose={() => adding.set(false)}
              onSaved={(saved) => {
                care.mutate(saved);
                adding.set(false);
              }}
            />
          </View>
        )}
      </If>
    </View>
  );
}

function SessionSheet(props: {
  open: boolean;
  clientId: string;
  onClose: () => void;
  onSaved: (care: ClientCareResponse) => void;
}) {
  return (
    <Sheet
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      closeOnSwipe
      accessibilityLabel={t("clients.care.addSession")}
      popupClass="max-h-[92%] rounded-t-(--radius-xl) bg-card"
      backdropClass="bg-black/40"
    >
      <SessionForm {...props} />
    </Sheet>
  );
}

function SessionForm(props: {
  clientId: string;
  onClose: () => void;
  onSaved: (care: ClientCareResponse) => void;
}) {
  // One id per form: a retry after a lost answer saves the same session, not a second one.
  const sessionId = crypto.randomUUID();
  const performedOn = signal(dateText(dateIn(new Date(), timeZone())));
  const region = signal<BodyRegion | null>(null);
  const reaction = signal<IplReaction>("none");
  const fluence = signal("");
  const filterNm = signal("");
  const shots = signal("");
  const notes = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function save() {
    if (busy()) return;
    const input = sessionInput({
      performedOn: performedOn(),
      region: region(),
      reaction: reaction(),
      fluence: fluence(),
      filterNm: filterNm(),
      shots: shots(),
      notes: notes(),
    });
    if (typeof input === "string") {
      Haptics.notification("error");
      return failure.set(input);
    }
    busy.set(true);
    failure.set(null);
    try {
      const saved = await requireApi().admin.clients.saveIplSession(
        props.clientId,
        sessionId,
        input,
      );
      Haptics.notification("success");
      props.onSaved(saved);
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
    } finally {
      busy.set(false);
    }
  }

  const field =
    "min-h-12 rounded-(--radius-lg) border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground";

  return (
    <Scroll contentClass="gap-4 p-5 pb-8" keyboardShouldPersistTaps="handled">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Text class="text-xl font-display font-semibold text-foreground">{t("clients.care.addSession")}</Text>

      <Labeled label={t("clients.care.date")}>
        <Input
          testID="session-date"
          accessibilityLabel={t("clients.care.date")}
          value={performedOn()}
          onChange={(event) => performedOn.set(event.value)}
          keyboardType="numbers-and-punctuation"
          maxLength={10}
          class={field}
        />
      </Labeled>

      <Labeled label={t("clients.care.region")}>
        <Chips
          prefix="session-region"
          options={BODY_REGIONS.map((value) => ({ value, label: regionLabel(value) }))}
          value={region()}
          onChange={(value) => region.set(value)}
        />
      </Labeled>

      <View class="flex-row gap-3">
        <View class="flex-1">
          <Labeled label={t("clients.care.fluence")}>
            <Input
              testID="session-fluence"
              accessibilityLabel={t("clients.care.fluence")}
              value={fluence()}
              onChange={(event) => fluence.set(event.value)}
              keyboardType="decimal-pad"
              placeholder="J/cm²"
              class={field}
            />
          </Labeled>
        </View>
        <View class="flex-1">
          <Labeled label={t("clients.care.filter")}>
            <Input
              testID="session-filter"
              accessibilityLabel={t("clients.care.filter")}
              value={filterNm()}
              onChange={(event) => filterNm.set(event.value)}
              keyboardType="number-pad"
              placeholder="nm"
              class={field}
            />
          </Labeled>
        </View>
        <View class="flex-1">
          <Labeled label={t("clients.care.shots")}>
            <Input
              testID="session-shots"
              accessibilityLabel={t("clients.care.shots")}
              value={shots()}
              onChange={(event) => shots.set(event.value)}
              keyboardType="number-pad"
              class={field}
            />
          </Labeled>
        </View>
      </View>

      <Labeled label={t("clients.care.reactionTitle")}>
        <Chips
          prefix="session-reaction"
          options={IPL_REACTIONS.map((value) => ({ value, label: reactionLabel(value) }))}
          value={reaction()}
          onChange={(value) => reaction.set(value)}
        />
      </Labeled>

      <Labeled label={t("clients.care.notes")}>
        <Input
          testID="session-notes"
          accessibilityLabel={t("clients.care.notes")}
          value={notes()}
          onChange={(event) => notes.set(event.value)}
          multiline
          maxLength={2000}
          class={`${field} min-h-20 py-3`}
        />
      </Labeled>

      <If when={failure()}>
        <View class="rounded-(--radius-lg) bg-danger-soft p-3" accessibilityLiveRegion="assertive">
          <Text class="text-sm text-danger-fg">{failure()}</Text>
        </View>
      </If>

      <View class="gap-3 pt-1">
        <ActionButton
          testID="session-save"
          label={t("clients.care.saveSession")}
          busy={busy()}
          onPress={() => void save()}
        />
        <ActionButton
          tone="ghost"
          label={t("common.cancel")}
          disabled={busy()}
          onPress={props.onClose}
        />
      </View>
    </Scroll>
  );
}

function Labeled(props: { label: string; children: JSX.Element }) {
  return (
    <View class="gap-1.5">
      <Text class="text-sm font-medium text-foreground">{props.label}</Text>
      {props.children}
    </View>
  );
}

/** A choice among a few options as wrapping chips: each a big touch target, one selected. */
export function Chips<T extends string>(props: {
  prefix: string;
  options: readonly { value: T; label: string }[];
  value: T | null;
  onChange: (value: T) => void;
}) {
  return (
    <View class="flex-row flex-wrap gap-2" role="radiogroup">
      <Each of={props.options}>
        {(option) => (
          <Button
            testID={`${props.prefix}-${option().value}`}
            role="radio"
            selected={props.value === option().value}
            onPress={() => {
              props.onChange(option().value);
              Haptics.selection();
            }}
            class="min-h-11 justify-center rounded-full border border-input px-3.5 active:bg-muted selected:border-primary selected:bg-primary"
          >
            <Text
              class={`text-sm ${props.value === option().value ? "font-semibold text-primary-foreground" : "text-foreground"}`}
            >
              {option().label}
            </Text>
          </Button>
        )}
      </Each>
    </View>
  );
}
