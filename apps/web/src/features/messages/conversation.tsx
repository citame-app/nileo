import { MESSAGE_MAX_LENGTH, type MessagePage, type SendMessage } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { Textarea } from "~/components/ui/textarea";
import { useI18n } from "~/i18n/react";
import { cn } from "~/lib/cn";

/** Clients have no live stream; they poll while the conversation is open. */
export const CLIENT_POLL_MS = 20_000;

/**
 * One conversation between a client and the salon. `viewer` decides which side is "mine".
 * Opening it marks the other side's messages as read.
 */
export function Conversation({
  viewer,
  queryKey,
  load,
  send,
  markRead,
  pollMs,
}: {
  viewer: "client" | "staff";
  queryKey: readonly unknown[];
  load: (signal?: AbortSignal) => Promise<MessagePage>;
  send: (input: SendMessage) => Promise<MessagePage>;
  markRead: () => Promise<MessagePage>;
  pollMs?: number;
}) {
  const { t, locale } = useI18n();
  const online = useOnline();
  const client = useQueryClient();
  const label = useId();
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => load(signal),
    refetchInterval: pollMs ?? false,
  });
  const [draft, setDraft] = useState("");
  const key = useRef(crypto.randomUUID());
  const read = useMutation({
    mutationFn: markRead,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["messages"] }),
  });
  const unread = query.data?.unread ?? 0;
  // read only when new messages arrive.
  useEffect(() => {
    if (unread > 0 && !read.isPending) read.mutate();
  }, [unread]);
  const post = useMutation({
    mutationFn: () => send({ body: draft.trim(), idempotencyKey: key.current }),
    onSuccess: (data) => {
      setDraft("");
      key.current = crypto.randomUUID();
      client.setQueryData(queryKey, data);
      void client.invalidateQueries({ queryKey: ["messages"] });
    },
  });
  const end = useRef<HTMLLIElement>(null);
  const count = query.data?.messages.length ?? 0;
  // scroll when the list grows.
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [count]);
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  if (query.isPending) return <Skeleton className="h-48" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return (
    <div className="flex min-h-0 flex-col gap-3">
      <ol
        aria-labelledby={label}
        aria-live="polite"
        className="max-h-[60dvh] min-h-40 space-y-3 overflow-y-auto rounded-xl border border-line bg-surface p-3"
      >
        <li id={label} className="sr-only">
          {t("messages.conversation")}
        </li>
        {query.data.messages.length === 0 && (
          <li className="text-sm text-muted">{t(`messages.empty.${viewer}`)}</li>
        )}
        {query.data.messages.map((message) => {
          const mine = message.author === viewer;
          return (
            <li key={message.id} className={cn("flex", mine ? "justify-end" : "justify-start")}>
              <div
                className={cn(
                  "max-w-[85%] rounded-lg px-3 py-2",
                  mine ? "bg-accent-soft text-accent-soft-fg" : "border border-line bg-bg",
                )}
              >
                <p className="text-xs text-muted">
                  {message.author === "staff"
                    ? (message.staffName ?? t("messages.salon"))
                    : t(viewer === "client" ? "messages.you" : "messages.client")}
                  {" · "}
                  <time dateTime={message.createdAt}>
                    {time.format(new Date(message.createdAt))}
                  </time>
                </p>
                <p className="whitespace-pre-wrap break-words">{message.body}</p>
              </div>
            </li>
          );
        })}
        <li ref={end} aria-hidden="true" />
      </ol>
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.trim()) post.mutate();
        }}
      >
        <label htmlFor={`${label}-draft`} className="block text-sm font-medium">
          {t("messages.write")}
        </label>
        <Textarea
          id={`${label}-draft`}
          className="min-h-24"
          maxLength={MESSAGE_MAX_LENGTH}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && draft.trim())
              post.mutate();
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted">{t(`messages.privacy.${viewer}`)}</p>
          <Button type="submit" disabled={!online || !draft.trim() || post.isPending}>
            {t("messages.send")}
          </Button>
        </div>
        {post.isError && <ErrorState error={post.error} />}
      </form>
    </div>
  );
}
