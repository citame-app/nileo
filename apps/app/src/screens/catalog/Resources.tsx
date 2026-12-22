/**
 * The salon's rooms, equipment and stations: what bookings share, and how many at once. A resource
 * is never deleted; switching it off keeps its history and frees nothing booked.
 */
import type { Resource } from "@sob/contracts";
import { computed, List, resource, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions } from "../../data/workspace";
import { ActionButton, EmptyState, ErrorState, Loading, Pill, HeaderActions } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import {
  AddButton,
  Chip,
  catalogChanged,
  catalogRevision,
  Field,
  FormFailure,
  FormSheet,
  isConflict,
  Notice,
  newKey,
  Page,
  Stepper,
  saveFailure,
  TextField,
} from "./shared";

type Kind = Resource["kind"];
const KINDS: readonly Kind[] = ["room", "equipment", "station", "other"];

function kindLabel(kind: Kind): string {
  switch (kind) {
    case "room":
      return t("catalog.resources.room");
    case "equipment":
      return t("catalog.resources.equipment");
    case "station":
      return t("catalog.resources.station");
    default:
      return t("catalog.resources.other");
  }
}

interface Draft {
  name: string;
  kind: Kind;
  capacity: number;
  active: boolean;
  /** Off: the resource follows the professionals' and salon's hours. */
  ownHours: boolean;
  /** "10:00-14:00, 16:00-20:00" per weekday; empty means closed that day. */
  hours: Record<number, string>;
}

/** Monday first; 0 is Sunday as in the API. */
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;

function hoursText(hours: Resource["weeklyHours"]): Record<number, string> {
  return Object.fromEntries(
    WEEK.map((day) => [
      day,
      (hours ?? [])
        .filter((h) => h.weekday === day)
        .map((h) => `${h.startTime}-${h.endTime}`)
        .join(", "),
    ]),
  );
}

/** The typed hours as ranges, or null when one of them can't be read. */
export function parseResourceHours(text: Record<number, string>) {
  const ranges: { weekday: number; startTime: string; endTime: string }[] = [];
  for (const day of WEEK) {
    const parts = (text[day] ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    for (const part of parts) {
      const match = /^(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})$/.exec(part);
      if (!match) return null;
      const time = (h?: string, m?: string) => `${(h ?? "").padStart(2, "0")}:${m ?? ""}`;
      const range = {
        weekday: day,
        startTime: time(match[1], match[2]),
        endTime: time(match[3], match[4]),
      };
      if (range.startTime >= range.endTime || range.endTime > "24:00") return null;
      ranges.push(range);
    }
  }
  return ranges;
}

const weekdayName = (day: number) =>
  new Intl.DateTimeFormat(displayLocale(), { weekday: "long", timeZone: "UTC" }).format(
    new Date(Date.UTC(2026, 2, 1 + day)),
  );

export function Resources() {
  const canEdit = () => permissions()?.editCatalog === true;
  const list = resource(
    () => (canEdit() ? catalogRevision() + 1 : null),
    async () => (await requireApi().resources.list()).resources,
  );
  const sorted = computed(() =>
    [...(list() ?? [])].sort(
      (a, b) =>
        Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, displayLocale()),
    ),
  );
  /** The resource the sheet edits: `"new"` for a new one. */
  const editing = signal<Resource | "new" | null>(null);
  /** Set after a save found someone else's change: the list reloaded and says so. */
  const conflicted = signal(false);

  return (
    <Page
      testID="catalog-resources"
      title={t("catalog.resources.title")}
      right={
        <HeaderActions when={canEdit()}>
          <AddButton
            testID="resource-add"
            label={t("catalog.resources.add")}
            onPress={() => {
              conflicted.set(false);
              editing.set("new");
            }}
          />
        </HeaderActions>
      }
    >
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <If
          when={!(list.error() && !list())}
          else={<ErrorState error={list.error()} onRetry={list.refetch} />}
        >
          <If when={conflicted()}>
            <View class="px-4 pt-3">
              <Notice tone="warning" text={t("errors.conflict")} />
            </View>
          </If>
          <If when={list()} else={<Loading />}>
            <List
              testID="resources-list"
              each={sorted()}
              keyExtractor={(r) => r.id}
              estimatedItemSize={64}
              refreshing={list.loading() && list() !== undefined}
              onRefresh={list.refetch}
              style={{ flex: 1 }}
              contentClass="px-4 pb-8 pt-2"
              empty={() => (
                <EmptyState
                  title={t("catalog.resources.emptyTitle")}
                  message={t("catalog.resources.emptyMessage")}
                />
              )}
            >
              {(item) => (
                <Button
                  testID={`resource-${item().id}`}
                  onPress={() => {
                    conflicted.set(false);
                    editing.set(item());
                  }}
                  class="min-h-16 flex-row items-center gap-3 border-b border-border py-3 active:bg-muted"
                >
                  <View class="flex-1 gap-1">
                    <Text class="text-base font-medium text-foreground">{item().name}</Text>
                    <Text class="text-sm text-muted-foreground">
                      {`${kindLabel(item().kind)} · ${t("catalog.resources.capacityValue", { count: item().capacity })}`}
                    </Text>
                  </View>
                  <If when={!item().active}>
                    <Pill label={t("catalog.resources.inactive")} />
                  </If>
                  <Text class="text-2xl text-muted-foreground">›</Text>
                </Button>
              )}
            </List>
          </If>
        </If>
      </If>
      <FormSheet
        open={editing() !== null}
        title={
          editing() === "new" ? t("catalog.resources.newTitle") : t("catalog.resources.editTitle")
        }
        onClose={() => editing.set(null)}
      >
        <If when={editing()}>
          {(current) => (
            <ResourceForm
              resource={current() === "new" ? null : (current() as Resource)}
              onClose={() => editing.set(null)}
              onSaved={() => {
                Haptics.notification("success");
                editing.set(null);
                catalogChanged();
              }}
              onConflict={() => {
                editing.set(null);
                conflicted.set(true);
                list.refetch();
              }}
            />
          )}
        </If>
      </FormSheet>
    </Page>
  );
}

function ResourceForm(props: {
  resource: Resource | null;
  onClose: () => void;
  onSaved: () => void;
  onConflict: () => void;
}) {
  // Made on each opening of the sheet, from the resource it shows now.
  const draft = signal<Draft>({
    name: props.resource?.name ?? "",
    kind: props.resource?.kind ?? "room",
    capacity: props.resource?.capacity ?? 1,
    active: props.resource?.active ?? true,
    ownHours: Boolean(props.resource?.weeklyHours),
    hours: hoursText(props.resource?.weeklyHours ?? null),
  });
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const key = newKey();
  const patch = (changes: Partial<Draft>) => draft.set({ ...draft(), ...changes });

  async function save() {
    if (busy()) return;
    const d = draft();
    if (!d.name.trim()) {
      failure.set(t("catalog.resources.nameRequired"));
      Haptics.notification("error");
      return;
    }
    const weeklyHours = d.ownHours ? parseResourceHours(d.hours) : null;
    if (d.ownHours && !weeklyHours) {
      failure.set(t("catalog.resources.hoursInvalid"));
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    const fields = { name: d.name.trim(), kind: d.kind, capacity: d.capacity, weeklyHours };
    try {
      if (props.resource)
        await requireApi().resources.update(props.resource.id, {
          ...fields,
          active: d.active,
          version: props.resource.version,
        });
      else await requireApi().resources.create({ ...fields, idempotencyKey: key });
      props.onSaved();
    } catch (error) {
      Haptics.notification("error");
      failure.set(saveFailure(error));
      if (isConflict(error)) props.onConflict();
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <TextField
        testID="resource-name"
        label={t("catalog.resources.name")}
        value={draft().name}
        onChange={(name) => patch({ name })}
        placeholder={t("catalog.resources.namePlaceholder")}
        maxLength={80}
      />
      <Field label={t("catalog.resources.kind")}>
        <View class="flex-row flex-wrap gap-2">
          <Each of={KINDS}>
            {(kind) => (
              <Chip
                testID={`resource-kind-${kind()}`}
                label={kindLabel(kind())}
                selected={draft().kind === kind()}
                onPress={() => patch({ kind: kind() })}
              />
            )}
          </Each>
        </View>
      </Field>
      <Field label={t("catalog.resources.capacity")} hint={t("catalog.resources.capacityHint")}>
        <Stepper
          testID="resource-capacity"
          label={t("catalog.resources.capacity")}
          value={draft().capacity}
          min={1}
          max={20}
          onChange={(capacity) => patch({ capacity })}
        />
      </Field>
      <View class="rounded-(--radius-lg) border border-border">
        <Toggle
          testID="resource-own-hours"
          label={t("catalog.resources.ownHours")}
          hint={t("catalog.resources.ownHoursHint")}
          checked={draft().ownHours}
          onChange={(ownHours) => patch({ ownHours })}
        />
      </View>
      <If when={draft().ownHours}>
        <Each of={[...WEEK]}>
          {(day) => (
            <TextField
              testID={`resource-hours-${day()}`}
              label={weekdayName(day())}
              value={draft().hours[day()] ?? ""}
              onChange={(text) => patch({ hours: { ...draft().hours, [day()]: text } })}
              placeholder={t("catalog.resources.hoursPlaceholder")}
              maxLength={120}
            />
          )}
        </Each>
      </If>
      <If when={props.resource}>
        <View class="rounded-(--radius-lg) border border-border">
          <Toggle
            testID="resource-active"
            label={t("catalog.resources.active")}
            hint={t("catalog.resources.activeHint")}
            checked={draft().active}
            onChange={(active) => patch({ active })}
          />
        </View>
      </If>
      <FormFailure text={failure()} />
      <ActionButton
        testID="resource-save"
        label={props.resource ? t("catalog.save") : t("catalog.resources.create")}
        busy={busy()}
        disabled={busy()}
        onPress={() => void save()}
      />
      <ActionButton
        tone="ghost"
        label={t("common.cancel")}
        disabled={busy()}
        onPress={props.onClose}
      />
    </View>
  );
}
