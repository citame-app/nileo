import type { MessageUsage as Usage } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { ErrorState, Skeleton } from "~/components/ui/states";
import type { Translator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

const APPOINTMENT_KINDS = [
  "confirmation",
  "reminder_24h",
  "reminder_2h",
  "cancellation",
  "rescheduled",
] as const;

/** Name of a usage source: a campaign or automation keeps its own name. */
export function usageSourceName(t: Translator, source: Usage["sources"][number]) {
  if (source.kind === "account") return t("usage.source.account");
  if (source.kind === "appointment") {
    const kind = APPOINTMENT_KINDS.find((value) => value === source.name);
    return kind ? t(`usage.kind.${kind}`) : (source.name ?? t("usage.source.appointment"));
  }
  return source.name ?? t(`usage.source.${source.kind}`);
}

/** Messages sent this month by channel (with last month to compare) and by source. */
export function MessageUsage() {
  const { t, locale } = useI18n();
  const query = useQuery({
    queryKey: ["marketing", "usage"],
    queryFn: () => api().marketing.usage(),
  });
  if (query.isPending) return <Skeleton className="h-32" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const usage = query.data;
  const month = (value: string) =>
    new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(
      new Date(`${value}-01T12:00:00Z`),
    );
  const number = new Intl.NumberFormat(locale);
  return (
    <section aria-labelledby="message-usage" className="space-y-4">
      <div>
        <h2 id="message-usage" className="text-heading">
          {t("usage.title")}
        </h2>
        <p className="text-sm text-muted">{t("usage.lead", { month: month(usage.month) })}</p>
      </div>
      <dl className="grid gap-3 sm:grid-cols-3">
        {usage.channels.map((channel) => (
          <div key={channel.channel} className="rounded-xl border border-line bg-surface p-4">
            <dt className="text-sm text-muted">{t(`usage.channel.${channel.channel}`)}</dt>
            <dd className="font-display text-2xl tabular-nums">{number.format(channel.current)}</dd>
            <dd className="text-sm text-muted">
              {t("usage.previous", {
                month: month(usage.previousMonth),
                count: number.format(channel.previous),
              })}
            </dd>
          </div>
        ))}
      </dl>
      {usage.sources.length > 0 && (
        <table className="w-full text-sm">
          <caption className="sr-only">{t("usage.bySource")}</caption>
          <thead>
            <tr className="text-left text-muted">
              <th className="py-1 font-normal">{t("usage.source")}</th>
              <th className="py-1 font-normal">{t("usage.channel")}</th>
              <th className="py-1 text-right font-normal">{t("usage.sent")}</th>
            </tr>
          </thead>
          <tbody>
            {usage.sources.map((source) => (
              <tr
                key={`${source.kind}-${source.id ?? source.name}-${source.channel}`}
                className="border-t border-line"
              >
                <td className="py-1">
                  {usageSourceName(t, source)}
                  {(source.kind === "campaign" || source.kind === "automation") && (
                    <span className="text-muted"> · {t(`usage.source.${source.kind}`)}</span>
                  )}
                </td>
                <td className="py-1">{t(`usage.channel.${source.channel}`)}</td>
                <td className="py-1 text-right tabular-nums">{number.format(source.count)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
