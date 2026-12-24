import { publicChainKey } from "@sob/api-client";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

/** When the centre belongs to a chain, the booking page lets the visitor switch centre. */
export function ChainCentres({ salonName }: { salonName: string }) {
  const { t } = useI18n();
  const query = useQuery({
    queryKey: publicChainKey,
    queryFn: ({ signal }) => api().chain.publicCentres(signal),
    staleTime: 5 * 60_000,
  });
  const centres = query.data?.centres ?? [];
  if (centres.length === 0) return null;
  return (
    <details className="mb-6 rounded-xl border border-line bg-surface p-4">
      <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-2">
        <span className="font-medium">{t("chain.booking.here", { name: salonName })}</span>
        <span className="text-accent-text">{t("chain.booking.change")}</span>
      </summary>
      <ul className="mt-3 space-y-2">
        {centres.map((centre) => (
          <li key={centre.bookingUrl}>
            <a
              href={centre.bookingUrl}
              className="flex min-h-11 flex-col justify-center rounded-lg border border-line px-3 py-2 hover:border-accent"
            >
              <span className="font-medium">{t("chain.booking.go", { name: centre.name })}</span>
              {centre.address && <span className="text-sm text-muted">{centre.address}</span>}
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}
