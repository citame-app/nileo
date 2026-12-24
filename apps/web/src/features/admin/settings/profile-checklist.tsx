import type { ProfileCompleteness } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { CheckIcon } from "~/components/ui/icons";
import { Skeleton } from "~/components/ui/states";
import type { Translator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

export const profileCompletenessKey = ["admin", "settings", "profile-completeness"] as const;

/** One checklist line: what is missing, or how much is there. */
export function checklistDetail(t: Translator, item: ProfileCompleteness["items"][number]) {
  if (item.count === null) return null;
  if (item.key === "photos")
    return t("profileChecklist.photosCount", { count: item.count, target: item.target ?? 0 });
  if (item.key === "servicePrices" || item.key === "staffPhotos")
    return item.target
      ? t("profileChecklist.ofTotal", { count: item.count, total: item.target })
      : null;
  return null;
}

/**
 * Progress of the public profile: photos, description, hours, priced services, staff portraits,
 * address, social links and amenities. Refreshes whenever the settings change.
 */
export function ProfileChecklist() {
  const { t } = useI18n();
  const query = useQuery({
    queryKey: profileCompletenessKey,
    queryFn: () => api().admin.settings.profileCompleteness(),
  });
  if (query.isPending) return <Skeleton className="h-40" />;
  if (query.isError) return null;
  const data = query.data;
  return (
    <section
      aria-labelledby="profile-checklist"
      className="space-y-4 rounded-xl border border-line bg-surface p-5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="profile-checklist" className="text-heading">
          {t("profileChecklist.title")}
        </h2>
        <span className="text-sm text-muted">
          {t("profileChecklist.progress", { done: data.done, total: data.total })}
        </span>
      </div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={data.percent}
        aria-label={t("profileChecklist.title")}
        className="h-2 overflow-hidden rounded-full bg-line"
      >
        <div className="h-full rounded-full bg-accent" style={{ width: `${data.percent}%` }} />
      </div>
      {!data.published && (
        <p className="text-sm text-warning-fg">{t("profileChecklist.unpublished")}</p>
      )}
      <ul className="grid gap-2 sm:grid-cols-2">
        {data.items.map((item) => {
          const detail = checklistDetail(t, item);
          return (
            <li key={item.key} className="flex items-start gap-2">
              <span
                aria-hidden
                className={
                  item.done
                    ? "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-accent text-accent-fg"
                    : "mt-0.5 size-5 shrink-0 rounded-full border border-line"
                }
              >
                {item.done && <CheckIcon className="size-3.5" />}
              </span>
              <span>
                <span className={item.done ? "text-muted" : "font-medium"}>
                  {t(`profileChecklist.${item.key}`)}
                </span>
                <span className="sr-only">
                  {" "}
                  {t(item.done ? "profileChecklist.done" : "profileChecklist.pending")}
                </span>
                {detail && <span className="block text-xs text-muted">{detail}</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
