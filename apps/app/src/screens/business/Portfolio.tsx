/**
 * The portfolio the booking site shows: the centre's work as photos, each a draft until published.
 * A photo is added from the phone's library (with its caption and description), published after
 * confirming the client agreed to it, taken off the site, or removed. Images are fetched with the
 * device's token and shown from memory. Instagram imports stay on the web.
 */
import {
  CLIENT_PHOTO_INPUT_MAX_BYTES,
  PORTFOLIO_LIMIT,
  type PortfolioAdminPhoto,
} from "@sob/contracts";
import { cleanup, Image, List, Picker, resource, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { accessToken, account } from "../../auth/session";
import { failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime } from "../../format";
import {
  ActionButton,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  Pill,
  HeaderActions,
} from "../../ui/kit";
import { toBase64 } from "../clients/Photos";
import {
  confirm,
  Field,
  FormMessage,
  FormSheet,
  HeaderButton,
  Notice,
  Page,
  SheetActions,
  useSave,
} from "./parts";

async function loadImage(id: string): Promise<string> {
  const server = account()?.server;
  if (!server) throw new Error("Signed out");
  const url = `${server}/api/admin/portfolio/${id}/image`;
  const send = async (refresh: boolean) => {
    const token = await accessToken(refresh);
    return fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return URL.createObjectURL(await response.blob());
}

function PortfolioImage(props: { photo: PortfolioAdminPhoto; class: string }) {
  const src = resource(
    () => `${props.photo.id}:${props.photo.version}`,
    () => loadImage(props.photo.id),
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
            {src.error() ? t("business.portfolio.unavailable") : t("common.loading")}
          </Text>
        </View>
      }
    >
      {(url) => (
        <Image
          src={url()}
          accessibilityLabel={props.photo.alt}
          style={{ objectFit: "cover" }}
          class={props.class}
        />
      )}
    </If>
  );
}

export function Portfolio() {
  const canSee = () => permissions()?.editCatalog === true;
  const gallery = resource(
    () => (canSee() ? true : null),
    () => requireApi().portfolio.admin(),
  );
  const shown = signal<PortfolioAdminPhoto | null>(null);
  const picked = signal<string | null>(null);
  const notice = signal<{ text: string; tone: "danger" | "success" } | null>(null);
  const photos = () => gallery()?.photos ?? [];
  const full = () => photos().length >= PORTFOLIO_LIMIT;

  async function pick() {
    notice.set(null);
    if (full()) {
      notice.set({ tone: "danger", text: t("business.portfolio.full") });
      return;
    }
    try {
      const [image] = await Picker.pickImages({ maxDimension: 1024, quality: 0.8 });
      if (!image) return;
      const bytes = new Uint8Array(await image.file.arrayBuffer());
      if (bytes.length > CLIENT_PHOTO_INPUT_MAX_BYTES) {
        notice.set({ tone: "danger", text: t("business.portfolio.tooLarge") });
        return;
      }
      picked.set(toBase64(bytes));
    } catch (error) {
      notice.set({ tone: "danger", text: failureText(error) });
    }
  }

  function changed(text: string, tone: "danger" | "success") {
    shown.set(null);
    notice.set({ text, tone });
    void gallery.refetch();
  }

  return (
    <Page
      testID="business-portfolio"
      title={t("business.portfolio.title")}
      headerRight={
        <HeaderActions when={canSee()}>
          <HeaderButton
            testID="portfolio-add"
            label="+"
            accessibilityLabel={t("business.portfolio.add")}
            onPress={() => void pick()}
          />
        </HeaderActions>
      }
    >
      <If
        when={canSee()}
        else={
          <If when={permissions()} else={<Loading />}>
            <EmptyState
              title={t("business.noAccessTitle")}
              message={t("business.marketing.noAccess")}
            />
          </If>
        }
      >
        <If
          when={gallery()}
          else={
            <If when={gallery.error()} else={<Loading />}>
              <ErrorState error={gallery.error()} onRetry={() => void gallery.refetch()} />
            </If>
          }
        >
          <List
            testID="portfolio-list"
            each={photos()}
            keyExtractor={(photo) => photo.id}
            estimatedItemSize={112}
            refreshing={gallery.loading() && gallery() !== undefined}
            onRefresh={() => void gallery.refetch()}
            style={{ flex: 1 }}
            contentClass="gap-3 p-4 pb-12"
            header={() => (
              <View class="gap-3 pb-1">
                <If when={notice()}>
                  {(current) => (
                    <Notice testID="portfolio-notice" tone={current().tone} text={current().text} />
                  )}
                </If>
                <Text class="px-1 text-sm text-muted-foreground">
                  {t("business.portfolio.intro", {
                    count: String(photos().length),
                    limit: String(PORTFOLIO_LIMIT),
                  })}
                </Text>
              </View>
            )}
            empty={() => (
              <EmptyState
                title={t("business.portfolio.emptyTitle")}
                message={t("business.portfolio.emptyMessage")}
                action={
                  <ActionButton label={t("business.portfolio.add")} onPress={() => void pick()} />
                }
              />
            )}
          >
            {(photo) => (
              <Button
                testID={`portfolio-${photo().id}`}
                onPress={() => {
                  notice.set(null);
                  shown.set(photo());
                }}
                class="flex-row items-center gap-3 rounded-(--radius-xl) border border-border bg-card p-3 active:bg-muted"
              >
                <PortfolioImage photo={photo()} class="h-20 w-20 rounded-(--radius-lg)" />
                <View class="flex-1 gap-1">
                  <Text class="text-base text-foreground line-clamp-2">{photo().caption}</Text>
                  <Text class="text-xs text-muted-foreground">
                    {[
                      photo().serviceName,
                      formatDateTime(photo().createdAt, displayLocale(), timeZone()),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  <Pill
                    label={
                      photo().status === "published"
                        ? t("business.portfolio.published")
                        : t("business.portfolio.draft")
                    }
                    tone={photo().status === "published" ? "success" : "neutral"}
                  />
                </View>
              </Button>
            )}
          </List>
        </If>
      </If>
      <FormSheet
        open={shown() !== null}
        title={t("business.portfolio.photo")}
        onClose={() => shown.set(null)}
      >
        <If when={shown()}>
          {(photo) => (
            <PhotoActions
              photo={photo()}
              onDone={(text) => changed(text, "success")}
              onConflict={(text) => changed(text, "danger")}
            />
          )}
        </If>
      </FormSheet>
      <FormSheet
        open={picked() !== null}
        title={t("business.portfolio.add")}
        onClose={() => picked.set(null)}
      >
        <If when={picked()}>
          {(base64) => (
            <UploadForm
              base64={base64()}
              onClose={() => picked.set(null)}
              onSaved={() => {
                picked.set(null);
                notice.set({ tone: "success", text: t("business.portfolio.uploaded") });
                void gallery.refetch();
              }}
            />
          )}
        </If>
      </FormSheet>
    </Page>
  );
}

function PhotoActions(props: {
  photo: PortfolioAdminPhoto;
  onDone: (text: string) => void;
  onConflict: (text: string) => void;
}) {
  const busy = signal<"publish" | "unpublish" | "remove" | null>(null);
  const failure = signal<string | null>(null);
  const photo = props.photo;

  async function act(kind: "publish" | "unpublish" | "remove") {
    if (busy()) return;
    const ok =
      kind === "publish"
        ? await confirm({
            title: t("business.portfolio.publishTitle"),
            message: t("business.portfolio.publishMessage"),
            action: t("business.portfolio.publish"),
          })
        : kind === "remove"
          ? await confirm({
              title: t("business.portfolio.removeTitle"),
              message: t("business.portfolio.removeMessage"),
              action: t("business.portfolio.remove"),
              destructive: true,
            })
          : true;
    if (!ok) return;
    busy.set(kind);
    failure.set(null);
    try {
      const api = requireApi().portfolio;
      if (kind === "publish") await api.publish(photo.id, photo.version);
      else if (kind === "unpublish") await api.unpublish(photo.id, photo.version);
      else await api.remove(photo.id, photo.version);
      Haptics.notification("success");
      props.onDone(
        kind === "publish"
          ? t("business.portfolio.publishedDone")
          : kind === "unpublish"
            ? t("business.portfolio.unpublishedDone")
            : t("business.portfolio.removedDone"),
      );
    } catch (error) {
      Haptics.notification("error");
      if (failureKind(error) === "conflict") props.onConflict(failureText(error));
      else failure.set(failureText(error));
    } finally {
      busy.set(null);
    }
  }

  return (
    <View class="gap-4">
      <PortfolioImage photo={photo} class="aspect-square w-full rounded-(--radius-lg)" />
      <Text class="text-base text-foreground">{photo.caption}</Text>
      <If when={photo.alt !== photo.caption}>
        <Text class="text-sm text-muted-foreground">{photo.alt}</Text>
      </If>
      <If when={failure()}>
        <Notice text={failure() ?? ""} />
      </If>
      <If
        when={photo.status === "published"}
        else={
          <ActionButton
            testID="portfolio-publish"
            label={t("business.portfolio.publish")}
            busy={busy() === "publish"}
            disabled={busy() !== null}
            onPress={() => void act("publish")}
          />
        }
      >
        <ActionButton
          testID="portfolio-unpublish"
          tone="secondary"
          label={t("business.portfolio.unpublish")}
          busy={busy() === "unpublish"}
          disabled={busy() !== null}
          onPress={() => void act("unpublish")}
        />
      </If>
      <ActionButton
        testID="portfolio-remove"
        tone="danger"
        label={t("business.portfolio.remove")}
        busy={busy() === "remove"}
        disabled={busy() !== null}
        onPress={() => void act("remove")}
      />
    </View>
  );
}

function UploadForm(props: { base64: string; onClose: () => void; onSaved: () => void }) {
  // One id per picked photo: a retry after a lost answer does not add it twice.
  const key = crypto.randomUUID();
  const caption = signal("");
  const alt = signal("");
  const save = useSave(failureText);

  async function submit() {
    await save.run(async () => {
      const text = caption().trim();
      if (!text) throw new FormMessage(t("business.portfolio.captionRequired"));
      await requireApi().portfolio.upload({
        idempotencyKey: key,
        caption: text,
        alt: alt().trim() || text,
        serviceId: null,
        imageBase64: props.base64,
      });
      props.onSaved();
      return true;
    });
  }

  return (
    <View class="gap-4">
      <Image
        src={`data:image/jpeg;base64,${props.base64}`}
        accessibilityLabel={t("business.portfolio.preview")}
        style={{ objectFit: "cover" }}
        class="aspect-square w-full rounded-(--radius-lg)"
      />
      <Field
        testID="portfolio-caption"
        label={t("business.portfolio.caption")}
        value={caption()}
        onChange={caption.set}
        placeholder={t("business.portfolio.captionPlaceholder")}
        maxLength={300}
        autoCapitalize="sentences"
      />
      <Field
        testID="portfolio-alt"
        label={t("business.portfolio.alt")}
        value={alt()}
        onChange={alt.set}
        hint={t("business.portfolio.altHint")}
        maxLength={300}
        autoCapitalize="sentences"
      />
      <Text class="text-xs text-muted-foreground">{t("business.portfolio.draftHint")}</Text>
      <SheetActions
        testID="portfolio-upload"
        saveLabel={t("business.portfolio.upload")}
        busy={save.busy()}
        failure={save.failure()}
        onSave={() => void submit()}
        onCancel={props.onClose}
      />
    </View>
  );
}
