/**
 * The client's private photos (before and after, a skin condition to follow): thumbnails on their
 * page, one large in a sheet, and a new one from the phone's photo library. Images are private, so
 * each is fetched with the device's token and shown from memory, never from a public address.
 */
import {
  CLIENT_PHOTO_INPUT_MAX_BYTES,
  type ClientPhoto,
  type ClientPhotoUpload,
} from "@sob/contracts";
import { cleanup, Image, Picker, resource, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { accessToken, account } from "../../auth/session";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { formatDay, sentenceCase } from "../../format";
import { ActionButton, Card, ErrorState, failureText, Loading, SectionTitle } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";

/** The bytes as base64, in chunks so a large photo does not overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** A photo's image as a local URL, fetched with the device's bearer token. */
async function loadImage(clientId: string, photoId: string): Promise<string> {
  const server = account()?.server;
  if (!server) throw new Error("Signed out");
  const url = `${server}/api/admin/clients/${clientId}/photos/${photoId}/image`;
  const send = async (refresh: boolean) => {
    const token = await accessToken(refresh);
    return fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return URL.createObjectURL(await response.blob());
}

function PhotoImage(props: { clientId: string; photo: ClientPhoto; class: string }) {
  const src = resource(
    () => props.photo.id,
    (id) => loadImage(props.clientId, id),
  );
  cleanup(() => {
    const url = src();
    if (url) URL.revokeObjectURL(url);
  });
  return (
    <If
      when={src()}
      else={
        <View class={`items-center justify-center bg-muted ${props.class}`}>
          <Text class="text-xs text-muted-foreground">
            {src.error() ? t("clients.photos.unavailable") : t("common.loading")}
          </Text>
        </View>
      }
    >
      {(url) => (
        <Image
          src={url()}
          accessibilityLabel={props.photo.caption}
          style={{ objectFit: "cover" }}
          class={props.class}
        />
      )}
    </If>
  );
}

export function PhotosSection(props: { clientId: string }) {
  const photos = resource(
    () => props.clientId,
    (id) => requireApi().admin.clients.photos(id),
  );
  const shown = signal<ClientPhoto | null>(null);
  const picked = signal<{ base64: string } | null>(null);
  const failure = signal<string | null>(null);

  async function pick() {
    failure.set(null);
    try {
      const [image] = await Picker.pickImages({ maxDimension: 1024, quality: 0.8 });
      if (!image) return;
      const bytes = new Uint8Array(await image.file.arrayBuffer());
      if (bytes.length > CLIENT_PHOTO_INPUT_MAX_BYTES) {
        failure.set(t("clients.photos.tooLarge"));
        return;
      }
      picked.set({ base64: toBase64(bytes) });
    } catch (error) {
      failure.set(failureText(error));
    }
  }

  return (
    <View>
      <SectionTitle>{t("clients.photos.title")}</SectionTitle>
      <If
        when={photos()}
        else={
          <Card>
            <If when={photos.error()} else={<Loading />}>
              <ErrorState error={photos.error()} onRetry={() => void photos.refetch()} />
            </If>
          </Card>
        }
      >
        {(loaded) => (
          <View class="gap-3">
            <If
              when={loaded().photos.length > 0}
              else={
                <Card class="p-4">
                  <Text class="text-sm text-muted-foreground">{t("clients.photos.none")}</Text>
                </Card>
              }
            >
              <View class="flex-row flex-wrap gap-2">
                <Each of={loaded().photos}>
                  {(photo) => (
                    <Button
                      testID={`photo-${photo().id}`}
                      accessibilityLabel={photo().caption}
                      onPress={() => shown.set(photo())}
                      class="overflow-hidden rounded-(--radius-lg) active:opacity-80"
                    >
                      <PhotoImage clientId={props.clientId} photo={photo()} class="h-24 w-24" />
                    </Button>
                  )}
                </Each>
              </View>
            </If>
            <If when={failure()}>
              <Text class="px-1 text-sm text-danger-fg">{failure()}</Text>
            </If>
            <If when={loaded().canEdit && loaded().photos.length < loaded().limit}>
              <ActionButton
                testID="photo-add"
                tone="secondary"
                label={t("clients.photos.add")}
                onPress={() => void pick()}
              />
            </If>
          </View>
        )}
      </If>

      <Sheet
        open={shown() !== null}
        onOpenChange={(event) => {
          if (!event.open) shown.set(null);
        }}
        closeOnSwipe
        accessibilityLabel={shown()?.caption ?? t("clients.photos.title")}
        popupClass="max-h-[92%] rounded-t-(--radius-xl) bg-card"
        backdropClass="bg-black/40"
      >
        <If when={shown()}>
          {(photo) => (
            <Scroll contentClass="gap-3 p-5 pb-8">
              <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
              <PhotoImage
                clientId={props.clientId}
                photo={photo()}
                class="aspect-square w-full rounded-(--radius-lg)"
              />
              <Text testID="photo-caption" class="text-base text-foreground">
                {photo().caption}
              </Text>
              <If when={photo().capturedOn}>
                {(date) => (
                  <Text class="text-sm text-muted-foreground">
                    {sentenceCase(formatDay(date(), displayLocale()))}
                  </Text>
                )}
              </If>
              <ActionButton
                tone="ghost"
                label={t("clients.photos.close")}
                onPress={() => shown.set(null)}
              />
            </Scroll>
          )}
        </If>
      </Sheet>

      <Sheet
        open={picked() !== null}
        onOpenChange={(event) => {
          if (!event.open) picked.set(null);
        }}
        closeOnSwipe
        accessibilityLabel={t("clients.photos.add")}
        popupClass="max-h-[92%] rounded-t-(--radius-xl) bg-card"
        backdropClass="bg-black/40"
      >
        <If when={picked()}>
          {(image) => (
            <UploadForm
              clientId={props.clientId}
              base64={image().base64}
              onClose={() => picked.set(null)}
              onSaved={() => {
                picked.set(null);
                void photos.refetch();
              }}
            />
          )}
        </If>
      </Sheet>
    </View>
  );
}

function UploadForm(props: {
  clientId: string;
  base64: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  // One key per picked photo: a retry after a lost answer does not store it twice.
  const idempotencyKey = crypto.randomUUID();
  const caption = signal("");
  const permission = signal(false);
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function upload() {
    if (busy()) return;
    if (!caption().trim()) return failure.set(t("clients.photos.captionRequired"));
    if (!permission()) return failure.set(t("clients.photos.permissionRequired"));
    busy.set(true);
    failure.set(null);
    const input: ClientPhotoUpload = {
      idempotencyKey,
      caption: caption().trim(),
      permissionConfirmed: true,
      imageBase64: props.base64,
    };
    try {
      await requireApi().admin.clients.uploadPhoto(props.clientId, input);
      Haptics.notification("success");
      props.onSaved();
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Scroll contentClass="gap-4 p-5 pb-8" keyboardShouldPersistTaps="handled">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Text class="text-xl font-display font-semibold text-foreground">{t("clients.photos.add")}</Text>
      <Image
        src={`data:image/jpeg;base64,${props.base64}`}
        accessibilityLabel={t("clients.photos.preview")}
        style={{ objectFit: "cover" }}
        class="aspect-square w-full rounded-(--radius-lg)"
      />
      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("clients.photos.caption")}</Text>
        <Input
          testID="photo-caption-input"
          accessibilityLabel={t("clients.photos.caption")}
          value={caption()}
          onChange={(event) => caption.set(event.value)}
          placeholder={t("clients.photos.captionPlaceholder")}
          maxLength={300}
          class="min-h-12 rounded-(--radius-lg) border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground"
        />
      </View>
      <Toggle
        testID="photo-permission"
        label={t("clients.photos.permission")}
        hint={t("clients.photos.permissionHint")}
        checked={permission()}
        onChange={(checked) => permission.set(checked)}
      />
      <If when={failure()}>
        <View class="rounded-(--radius-lg) bg-danger-soft p-3" accessibilityLiveRegion="assertive">
          <Text class="text-sm text-danger-fg">{failure()}</Text>
        </View>
      </If>
      <View class="gap-3 pt-1">
        <ActionButton
          testID="photo-upload"
          label={t("clients.photos.upload")}
          busy={busy()}
          onPress={() => void upload()}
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
