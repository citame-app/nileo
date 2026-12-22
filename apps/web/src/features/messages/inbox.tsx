import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { ChatIcon } from "~/components/ui/icons";
import { EmptyState, ErrorState, Skeleton } from "~/components/ui/states";
import { useCalendarLive } from "~/features/admin/calendar/live-provider";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { cn } from "~/lib/cn";
import { Conversation } from "./conversation";

/** Salon inbox: conversations with unread client messages first, then the most recent. */
export function MessageInbox({
  selected,
  onSelect,
}: {
  selected?: string;
  onSelect: (clientId: string | undefined) => void;
}) {
  const { t, locale } = useI18n();
  const live = useCalendarLive();
  const [page, setPage] = useState(1);
  const [onlyUnread, setOnlyUnread] = useState(false);
  const params = { page, ...(onlyUnread ? { unread: "1" as const } : {}) };
  const threads = useQuery({
    queryKey: ["messages", "threads", params],
    queryFn: ({ signal }) => api().messages.threads(params, signal),
    refetchInterval: live ? false : 30_000,
  });
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const current = threads.data?.threads.find((thread) => thread.clientId === selected);
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      <section
        aria-labelledby="message-threads"
        className={cn("space-y-3", selected && "max-lg:hidden")}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="message-threads" className="text-heading">
            {t("messages.threads")}
          </h2>
          <Button
            variant="ghost"
            aria-pressed={onlyUnread}
            onClick={() => {
              setOnlyUnread((value) => !value);
              setPage(1);
            }}
          >
            {t("messages.onlyUnread", { n: threads.data?.unreadThreads ?? 0 })}
          </Button>
        </div>
        {threads.isPending && <Skeleton className="h-40" />}
        {threads.isError && (
          <ErrorState error={threads.error} onRetry={() => void threads.refetch()} />
        )}
        {threads.data?.threads.length === 0 && (
          <EmptyState icon={<ChatIcon width={24} height={24} />} title={t("messages.noThreads")} />
        )}
        <ul className="space-y-2">
          {threads.data?.threads.map((thread) => (
            <li key={thread.clientId}>
              <button
                type="button"
                aria-current={thread.clientId === selected ? "true" : undefined}
                onClick={() => onSelect(thread.clientId)}
                className={cn(
                  "w-full rounded-lg border border-line bg-surface p-3 text-left hover:bg-bg",
                  thread.clientId === selected && "border-accent",
                )}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className={cn("truncate", thread.unread > 0 && "font-semibold")}>
                    {thread.clientName}
                  </span>
                  {thread.unread > 0 && (
                    <span className="min-w-6 rounded-full bg-accent-soft px-1 text-center text-xs text-accent-soft-fg tabular-nums">
                      {thread.unread}
                    </span>
                  )}
                </span>
                <span className="block truncate text-sm text-muted">
                  {thread.lastAuthor === "staff" ? `${t("messages.salon")}: ` : ""}
                  {thread.preview}
                </span>
                <span className="block text-xs text-muted">
                  {time.format(new Date(thread.lastAt))}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {threads.data && threads.data.total > threads.data.pageSize && (
          <div className="flex items-center gap-2">
            <Button variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>
              {t("messages.previous")}
            </Button>
            <Button
              variant="ghost"
              disabled={page * threads.data.pageSize >= threads.data.total}
              onClick={() => setPage(page + 1)}
            >
              {t("messages.next")}
            </Button>
          </div>
        )}
      </section>
      <section
        aria-labelledby="message-thread"
        className={cn(
          "min-w-0 space-y-3",
          !selected && "max-lg:hidden",
          !selected && threads.data?.threads.length === 0 && "hidden",
        )}
      >
        {selected ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <h2 id="message-thread" className="text-heading">
                {current?.clientName ?? t("messages.conversation")}
              </h2>
              <Button variant="ghost" className="lg:hidden" onClick={() => onSelect(undefined)}>
                {t("messages.back")}
              </Button>
            </div>
            <Conversation
              key={selected}
              viewer="staff"
              queryKey={["messages", "thread", selected]}
              load={(signal) => api().messages.thread(selected, signal)}
              send={(input) => api().messages.reply(selected, input)}
              markRead={() => api().messages.read(selected)}
              pollMs={live ? undefined : 30_000}
            />
          </>
        ) : (
          <div className="grid min-h-[17rem] place-items-center rounded-xl border border-dashed border-line px-6 text-center">
            <p id="message-thread" className="max-w-xs text-muted">
              {t("messages.choose")}
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
