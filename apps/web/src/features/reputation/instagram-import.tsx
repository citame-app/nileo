import type { InstagramMedia } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { servicesQuery } from "~/lib/queries";

const STATUS_KEY = ["portfolio", "instagram"] as const;

/**
 * Copies photos of the salon's Instagram account into the portfolio as private drafts.
 * Publishing them keeps the usual permission review.
 */
export function InstagramImport() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-xl border border-line bg-surface p-4"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-heading">{t("instagram.title")}</summary>
      {open && <InstagramPanel />}
    </details>
  );
}

function InstagramPanel() {
  const { t } = useI18n();
  const online = useOnline();
  const client = useQueryClient();
  const status = useQuery({ queryKey: STATUS_KEY, queryFn: () => api().instagram.status() });
  const [token, setToken] = useState("");
  const connect = useMutation({
    mutationFn: () => api().instagram.connect(token.trim()),
    onSuccess: (data) => {
      setToken("");
      client.setQueryData(STATUS_KEY, data);
    },
  });
  const disconnect = useMutation({
    mutationFn: () => api().instagram.disconnect(),
    onSuccess: (data) => client.setQueryData(STATUS_KEY, data),
  });
  if (status.isPending) return <Skeleton className="mt-4 h-24" />;
  if (status.isError)
    return <ErrorState error={status.error} onRetry={() => void status.refetch()} />;
  const state = status.data;
  return (
    <div className="mt-4 space-y-4">
      <p className="text-sm text-muted">{t("instagram.lead")}</p>
      {state.connected ? (
        <div className="flex flex-wrap items-center gap-3">
          <p>{t("instagram.linked", { username: `@${state.username ?? ""}` })}</p>
          {state.canManage && (
            <Button
              variant="ghost"
              disabled={!online || disconnect.isPending}
              onClick={() => disconnect.mutate()}
            >
              {t("instagram.unlink")}
            </Button>
          )}
        </div>
      ) : state.canManage ? (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            connect.mutate();
          }}
        >
          <TextField
            className="min-w-64 flex-1"
            label={t("instagram.token")}
            hint={t("instagram.tokenHint")}
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
          <Button type="submit" disabled={!online || token.trim().length < 20 || connect.isPending}>
            {t("instagram.link")}
          </Button>
        </form>
      ) : (
        <p>{t("instagram.askOwner")}</p>
      )}
      {connect.isError && <ErrorState error={connect.error} />}
      {disconnect.isError && <ErrorState error={disconnect.error} />}
      {state.connected && <MediaGrid />}
    </div>
  );
}

function MediaGrid() {
  const { t, locale } = useI18n();
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const after = cursors.at(-1);
  const media = useQuery({
    queryKey: [...STATUS_KEY, "media", after ?? ""],
    queryFn: () => api().instagram.media(after),
  });
  const [chosen, setChosen] = useState<InstagramMedia | null>(null);
  if (media.isPending) return <Skeleton className="h-40" />;
  if (media.isError) return <ErrorState error={media.error} onRetry={() => void media.refetch()} />;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  return (
    <div className="space-y-3">
      {media.data.media.length === 0 && <p className="text-muted">{t("instagram.empty")}</p>}
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {media.data.media.map((post) => (
          <li key={post.id} className="min-w-0 space-y-2 rounded-lg border border-line p-3">
            {post.imageUrl && (
              <img
                src={post.imageUrl}
                alt=""
                loading="lazy"
                referrerPolicy="no-referrer"
                width={320}
                height={320}
                className="aspect-square w-full rounded-md object-cover"
              />
            )}
            <p className="line-clamp-3 text-sm break-words">
              {post.caption ?? t("instagram.noCaption")}
            </p>
            {post.postedAt && (
              <p className="text-xs text-muted">{date.format(new Date(post.postedAt))}</p>
            )}
            <Button variant="secondary" onClick={() => setChosen(post)}>
              {t("instagram.import")}
            </Button>
            {chosen?.id === post.id && <ImportForm post={post} onDone={() => setChosen(null)} />}
          </li>
        ))}
      </ul>
      <div className="flex gap-3">
        {cursors.length > 1 && (
          <Button variant="ghost" onClick={() => setCursors((list) => list.slice(0, -1))}>
            {t("instagram.newer")}
          </Button>
        )}
        {media.data.next && (
          <Button
            variant="ghost"
            onClick={() => setCursors((list) => [...list, media.data.next ?? undefined])}
          >
            {t("instagram.older")}
          </Button>
        )}
      </div>
    </div>
  );
}

function ImportForm({ post, onDone }: { post: InstagramMedia; onDone: () => void }) {
  const { t } = useI18n();
  const online = useOnline();
  const client = useQueryClient();
  const toast = useToast();
  const catalog = useQuery(servicesQuery);
  const key = useRef(crypto.randomUUID());
  const [caption, setCaption] = useState((post.caption ?? "").trim().slice(0, 300));
  const [alt, setAlt] = useState("");
  const [serviceId, setServiceId] = useState("");
  const save = useMutation({
    mutationFn: () =>
      api().instagram.import({
        mediaId: post.id,
        idempotencyKey: key.current,
        caption: caption.trim(),
        alt: alt.trim(),
        serviceId: serviceId || null,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["portfolio", "admin"] });
      toast.success(t("instagram.imported"));
      onDone();
    },
  });
  const ready = caption.trim().length > 0 && alt.trim().length > 0;
  return (
    <form
      className="space-y-3 border-t border-line pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <TextField
        label={t("portfolio.caption")}
        value={caption}
        maxLength={300}
        onChange={(event) => setCaption(event.target.value)}
      />
      <TextField
        label={t("portfolio.alt")}
        hint={t("portfolio.altHint")}
        value={alt}
        maxLength={300}
        onChange={(event) => setAlt(event.target.value)}
      />
      <SelectField
        label={t("portfolio.service")}
        value={serviceId}
        options={[
          { value: "", label: t("portfolio.noService") },
          ...(catalog.data ?? []).map((service) => ({ value: service.id, label: service.name })),
        ]}
        onChange={setServiceId}
      />
      <p className="text-sm text-muted">{t("instagram.draftNotice")}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!online || !ready || save.isPending}>
          {t("instagram.importDraft")}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          {t("instagram.cancel")}
        </Button>
      </div>
      {save.isError && <ErrorState error={save.error} />}
    </form>
  );
}
