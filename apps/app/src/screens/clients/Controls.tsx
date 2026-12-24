/**
 * A client's tags and booking access as a bottom sheet. Tags group clients in the directory;
 * booking access marks a client the salon trusts (no deposit) or one who may not book at all,
 * with a reason that stays in the record. Saves name the version shown (409 when it moved on).
 */
import type { ClientControls, ClientControlsInput } from "@sob/contracts";
import { computed, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { ActionButton, failureText, Segmented } from "../../ui/kit";

type Access = ClientControls["bookingAccess"];

const TAG = /^[^,;\p{Cc}]{1,40}$/u;
const MAX_TAGS = 20;

/** A tag as the API stores it: trimmed and lower case. */
export const normalizeTag = (tag: string) => tag.normalize("NFKC").trim().toLowerCase();

/** The PATCH body for what changed; a string says why it cannot be saved; null: no change. */
export function controlsChange(
  current: ClientControls,
  tags: string[],
  access: Access,
  reason: string,
): ClientControlsInput | string | null {
  const tagsChanged =
    tags.length !== current.tags.length || tags.some((tag, i) => tag !== current.tags[i]);
  const accessChanged = access !== current.bookingAccess;
  if (!tagsChanged && !accessChanged) return null;
  if (accessChanged && reason.trim().length < 3) return t("clients.controls.reasonRequired");
  return {
    version: current.version,
    ...(tagsChanged ? { tags } : {}),
    ...(accessChanged ? { bookingAccess: access, reason: reason.trim() } : {}),
  };
}

export function accessLabel(access: Access): string {
  return t(`clients.controls.access.${access}`);
}

export function ControlsSheet(props: {
  open: boolean;
  controls: ClientControls;
  onClose: () => void;
  /** Called with what the API saved, or after a conflict to load the client again. */
  onSaved: (saved: ClientControls | null, message: string | null) => void;
}) {
  return (
    <Sheet
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      closeOnSwipe
      accessibilityLabel={t("clients.controls.title")}
      popupClass="max-h-[90%] rounded-t-(--radius-xl) bg-card"
      backdropClass="bg-black/40"
    >
      <ControlsBody {...props} />
    </Sheet>
  );
}

function ControlsBody(props: {
  controls: ClientControls;
  onClose: () => void;
  onSaved: (saved: ClientControls | null, message: string | null) => void;
}) {
  const tags = signal<string[]>([...props.controls.tags]);
  const draft = signal("");
  const access = signal<Access>(props.controls.bookingAccess);
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const accessChanged = computed(() => access() !== props.controls.bookingAccess);

  function addTag() {
    const tag = normalizeTag(draft());
    if (!tag) return;
    if (!TAG.test(tag)) return failure.set(t("clients.controls.tagInvalid"));
    if (tags().includes(tag)) return draft.set("");
    if (tags().length >= MAX_TAGS) return failure.set(t("clients.controls.tooManyTags"));
    tags.set([...tags(), tag]);
    draft.set("");
    failure.set(null);
    Haptics.selection();
  }

  async function save() {
    if (busy()) return;
    if (draft().trim()) addTag();
    const change = controlsChange(props.controls, tags(), access(), reason());
    if (change === null) return props.onClose();
    if (typeof change === "string") {
      Haptics.notification("error");
      return failure.set(change);
    }
    busy.set(true);
    failure.set(null);
    try {
      const saved = await requireApi().admin.clients.updateControls(
        props.controls.clientId,
        change,
      );
      Haptics.notification("success");
      props.onSaved(saved, null);
    } catch (error) {
      Haptics.notification("error");
      if (failureKind(error) === "conflict") props.onSaved(null, failureText(error));
      else failure.set(failureText(error));
    } finally {
      busy.set(false);
    }
  }

  const field =
    "min-h-12 rounded-(--radius-lg) border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground";

  return (
    <Scroll contentClass="gap-4 p-5 pb-8" keyboardShouldPersistTaps="handled">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Text class="text-xl font-display font-semibold text-foreground">{t("clients.controls.title")}</Text>

      <View class="gap-2">
        <Text class="text-sm font-medium text-foreground">{t("clients.controls.tags")}</Text>
        <If
          when={tags().length > 0}
          else={<Text class="text-sm text-muted-foreground">{t("clients.controls.noTags")}</Text>}
        >
          <View class="flex-row flex-wrap gap-2">
            <Each of={tags()}>
              {(tag) => (
                <Button
                  testID={`tag-remove-${tag()}`}
                  accessibilityLabel={t("clients.controls.removeTag", { tag: tag() })}
                  onPress={() => tags.set(tags().filter((item) => item !== tag()))}
                  class="min-h-9 flex-row items-center gap-1.5 rounded-full bg-secondary px-3 active:opacity-80"
                >
                  <Text class="text-sm font-semibold text-secondary-foreground">{tag()}</Text>
                  <Text class="text-sm text-secondary-foreground">×</Text>
                </Button>
              )}
            </Each>
          </View>
        </If>
        <View class="flex-row gap-2">
          <Input
            testID="tag-input"
            accessibilityLabel={t("clients.controls.newTag")}
            value={draft()}
            onChange={(event) => draft.set(event.value)}
            onSubmit={addTag}
            placeholder={t("clients.controls.newTag")}
            autoCapitalize="none"
            returnKeyType="done"
            maxLength={40}
            class={`${field} flex-1`}
          />
          <ActionButton
            testID="tag-add"
            tone="secondary"
            label={t("clients.controls.add")}
            disabled={!draft().trim()}
            onPress={addTag}
          />
        </View>
      </View>

      <If when={props.controls.canManageBookingAccess}>
        <View class="gap-2">
          <Text class="text-sm font-medium text-foreground">{t("clients.controls.booking")}</Text>
          <Segmented
            options={[
              { value: "normal", label: accessLabel("normal") },
              { value: "trusted", label: accessLabel("trusted") },
              { value: "blocked", label: accessLabel("blocked") },
            ]}
            value={access()}
            onChange={(value) => access.set(value)}
          />
          <Text class="text-xs text-muted-foreground">
            {t(`clients.controls.accessHint.${access()}`)}
          </Text>
          <If when={accessChanged()}>
            <Input
              testID="access-reason"
              accessibilityLabel={t("clients.controls.reason")}
              value={reason()}
              onChange={(event) => reason.set(event.value)}
              placeholder={t("clients.controls.reason")}
              maxLength={500}
              class={field}
            />
          </If>
        </View>
      </If>

      <If when={failure()}>
        <View class="rounded-(--radius-lg) bg-danger-soft p-3" accessibilityLiveRegion="assertive">
          <Text class="text-sm text-danger-fg">{failure()}</Text>
        </View>
      </If>

      <View class="gap-3 pt-1">
        <ActionButton
          testID="controls-save"
          label={t("clients.form.save")}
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
