import { careWarnings, hasCareWarnings } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { careKey } from "./care-sheets";

/**
 * Allergies and precautions from the client's care record, shown before treating or charging
 * them. Care data is health information: without directory access the request is refused and
 * nothing is shown, as when there is nothing to warn about.
 */
export function CareAlert({
  clientId,
  enabled = true,
  className = "",
}: {
  clientId: string | null | undefined;
  enabled?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const care = useQuery({
    queryKey: careKey(clientId ?? ""),
    queryFn: () => api().admin.clients.care(clientId ?? ""),
    enabled: enabled && Boolean(clientId),
    retry: false,
    staleTime: 60_000,
  });
  if (!care.data) return null;
  const warnings = careWarnings(care.data);
  if (!hasCareWarnings(warnings)) return null;
  return (
    <section
      role="alert"
      aria-label={t("care.alert.title")}
      className={`space-y-1 rounded-lg border border-danger-fg/50 bg-danger-soft p-3 text-danger-fg ${className}`}
    >
      <p className="text-sm font-semibold uppercase tracking-wide">{t("care.alert.title")}</p>
      {warnings.alerts && <p className="whitespace-pre-line">{warnings.alerts}</p>}
      {warnings.precautions.length > 0 && (
        <ul className="list-disc pl-5 text-sm">
          {warnings.precautions.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
