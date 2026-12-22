import { chainCentresKey } from "@sob/api-client";
import { useQuery } from "@tanstack/react-query";
import { HomeIcon } from "~/components/ui/icons";
import { PopoverContent, Popover as PopoverRoot, PopoverTrigger } from "~/components/ui/popover";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { OpenCentre } from "./reports/chain-report";

/**
 * The owner's way to another centre of the chain, like a business switcher: "Entrar" when that
 * centre lets this owner in with a one-time pass, otherwise "Abrir" in a new tab.
 */
export function CentreSwitcher({ inline = false }: { inline?: boolean }) {
  const { t } = useI18n();
  const centres = useQuery({
    queryKey: chainCentresKey,
    queryFn: ({ signal }) => api().chain.centres(signal),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const list = centres.data?.centres ?? [];
  if (!list.length) return null;
  const body = (
    <ul aria-label={t("chain.switchTitle")} className="space-y-2">
      {list.map((centre) => (
        <li key={centre.id} className="flex items-center justify-between gap-3">
          <span className="min-w-0">
            <span className="block truncate font-medium">{centre.name}</span>
            {centre.address && (
              <span className="block truncate text-xs text-muted">{centre.address}</span>
            )}
          </span>
          <OpenCentre id={centre.id} url={centre.url} name={centre.name} path="/admin" />
        </li>
      ))}
    </ul>
  );
  if (inline)
    return (
      <section
        aria-label={t("chain.switchTitle")}
        className="mt-4 space-y-2 border-t border-line pt-4"
      >
        <h2 className="px-3 text-sm font-semibold text-muted">{t("chain.switchTitle")}</h2>
        <div className="px-3">{body}</div>
      </section>
    );
  return (
    <PopoverRoot>
      <PopoverTrigger className="mt-auto flex min-h-11 items-center gap-3 rounded-md px-3 text-left text-[0.95rem] font-medium text-muted transition-colors hover:bg-sunken hover:text-fg">
        <HomeIcon width={20} height={20} />
        <span className="admin-nav-label">{t("chain.switch")}</span>
      </PopoverTrigger>
      <PopoverContent side="right" align="end" className="w-80 p-4">
        <p className="font-semibold">{t("chain.switchTitle")}</p>
        <p className="text-xs text-muted">{t("chain.switchHelp")}</p>
        {body}
      </PopoverContent>
    </PopoverRoot>
  );
}
