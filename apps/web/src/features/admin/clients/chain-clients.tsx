import { chainClientCentresKey, chainClientSearchKey } from "@sob/api-client";
import type { ChainClient, ChainClientLookup, ChainClientSearch } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { ErrorState, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateWithYear, formatTime, localDateOf } from "~/lib/format";

/** The other centres this one may ask about a client; empty outside a chain. */
export const useChainClientCentres = (enabled = true) =>
  useQuery({
    queryKey: chainClientCentresKey,
    queryFn: ({ signal }) => api().chain.clientCentres(signal),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });

const useChainSearch = (lookup: ChainClientLookup | null) =>
  useQuery({
    queryKey: chainClientSearchKey(lookup ?? {}),
    queryFn: ({ signal }) => api().chain.searchClients(lookup ?? {}, signal),
    enabled: lookup !== null,
    staleTime: 60_000,
    retry: false,
  });

/** On a client's profile: what the other centres of the chain know about them. */
export function ChainClientPanel({ phone, email }: { phone: string | null; email: string | null }) {
  const { t } = useI18n();
  const centres = useChainClientCentres();
  const [asked, setAsked] = useState(false);
  const hasContact = Boolean(phone || email);
  const search = useChainSearch(
    asked && hasContact ? { ...(phone ? { phone } : {}), ...(email ? { email } : {}) } : null,
  );
  if (!centres.data?.centres.length) return null;
  return (
    <section
      aria-labelledby="chain-client"
      className="max-w-xl space-y-3 rounded-xl border border-line bg-surface p-4"
    >
      <h3 id="chain-client" className="font-semibold">
        {t("chain.clients.title")}
      </h3>
      <p className="text-sm text-muted">{t("chain.clients.lead")}</p>
      {hasContact ? (
        <Button
          variant="secondary"
          loading={search.isFetching}
          onClick={() => (asked ? void search.refetch() : setAsked(true))}
        >
          {t("chain.clients.search")}
        </Button>
      ) : (
        <p className="text-sm text-muted">{t("chain.clients.noContact")}</p>
      )}
      {search.isError && <ErrorState error={search.error} />}
      {search.data && <ChainResults result={search.data} />}
    </section>
  );
}

/** In the clients list: find a client of another centre and copy them here. */
export function ChainClientFinder({
  initial,
  canImport,
  onImported,
}: {
  initial: string;
  canImport: boolean;
  onImported: (id: string) => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [phone, setPhone] = useState(() => (initial.includes("@") ? "" : initial));
  const [email, setEmail] = useState(() => (initial.includes("@") ? initial : ""));
  const [lookup, setLookup] = useState<ChainClientLookup | null>(() => draftLookup(initial));
  const [missing, setMissing] = useState(false);
  const search = useChainSearch(lookup);
  const copy = useMutation({
    mutationFn: (input: { centreId: string; ref: string }) =>
      api().chain.importClient({ ...input, id: crypto.randomUUID() }),
    onSuccess: async (client) => {
      await queryClient.invalidateQueries({ queryKey: ["admin", "clients"] });
      toast.success(t("chain.clients.imported"));
      onImported(client.id);
    },
  });
  return (
    <section aria-labelledby="chain-finder" className="space-y-4">
      <h2 id="chain-finder" className="sr-only">
        {t("chain.clients.tab")}
      </h2>
      <p className="max-w-prose text-sm text-muted">{t("chain.clients.findLead")}</p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const next: ChainClientLookup = {
            ...(phone.trim() ? { phone: phone.trim() } : {}),
            ...(email.trim() ? { email: email.trim() } : {}),
          };
          setMissing(!next.phone && !next.email);
          if (next.phone || next.email) setLookup(next);
        }}
      >
        <TextField
          className="w-48"
          label={t("chain.clients.phone")}
          type="tel"
          autoComplete="off"
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
        />
        <TextField
          className="w-64"
          label={t("chain.clients.email")}
          type="email"
          autoComplete="off"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <Button type="submit" loading={search.isFetching} disabled={!online}>
          {t("chain.clients.find")}
        </Button>
      </form>
      {missing && <p className="text-sm text-danger-fg">{t("chain.clients.needOne")}</p>}
      {search.isError && <ErrorState error={search.error} />}
      {copy.isError && <ErrorState error={copy.error} />}
      {search.data && (
        <ChainResults
          result={search.data}
          action={
            canImport
              ? (centre, client) => (
                  <Button
                    variant="secondary"
                    disabled={!online || copy.isPending}
                    loading={copy.isPending && copy.variables?.ref === client.ref}
                    aria-label={t("chain.clients.importNamed", {
                      name: client.name,
                      centre: centre.centreName,
                    })}
                    onClick={() => copy.mutate({ centreId: centre.centreId, ref: client.ref })}
                  >
                    {t("chain.clients.import")}
                  </Button>
                )
              : undefined
          }
        />
      )}
    </section>
  );
}

function draftLookup(text: string): ChainClientLookup | null {
  const value = text.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return { email: value };
  if ((value.match(/\d/g) ?? []).length >= 6 && /^[+\d\s().-]+$/.test(value))
    return { phone: value };
  return null;
}

type CentreResult = ChainClientSearch["centres"][number];

function ChainResults({
  result,
  action,
}: {
  result: ChainClientSearch;
  action?: (centre: CentreResult, client: ChainClient) => React.ReactNode;
}) {
  const { t } = useI18n();
  return (
    <ul className="space-y-3" aria-live="polite">
      {result.centres.map((centre) => (
        <li key={centre.centreId} className="space-y-2">
          <p className="font-medium">{centre.centreName}</p>
          {centre.error ? (
            <p className="text-sm text-danger-fg">
              {t("chain.clients.error", { name: centre.centreName })}
            </p>
          ) : centre.clients.length === 0 ? (
            <p className="text-sm text-muted">
              {t("chain.clients.none", { name: centre.centreName })}
            </p>
          ) : (
            <ul className="space-y-2">
              {centre.clients.map((client) => (
                <li key={client.ref}>
                  <ChainClientCard client={client} action={action?.(centre, client)} />
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

function ChainClientCard({ client, action }: { client: ChainClient; action?: React.ReactNode }) {
  const { t, locale, timeZone } = useI18n();
  const day = (date: string) => formatDateWithYear(date, locale);
  const instant = (value: string) =>
    `${day(localDateOf(value, timeZone))} ${formatTime(value, timeZone, locale)}`;
  return (
    <article className="space-y-2 rounded-lg border border-line p-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">{client.name}</p>
          <p className="text-muted">{[client.phone, client.email].filter(Boolean).join(" · ")}</p>
        </div>
        {action}
      </div>
      <p>
        {[
          t("chain.clients.visits", { count: client.visits }),
          client.lastVisit ? t("chain.clients.lastVisit", { date: day(client.lastVisit) }) : null,
          client.points > 0 ? t("chain.clients.points", { count: client.points }) : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {client.upcoming.length > 0 && (
        <div>
          <p className="font-medium">{t("chain.clients.upcoming")}</p>
          <ul className="text-muted">
            {client.upcoming.map((item) => (
              <li key={item.startsAt}>
                {instant(item.startsAt)} · {item.services.join(", ")}
              </li>
            ))}
          </ul>
        </div>
      )}
      {client.passes.length > 0 && (
        <div>
          <p className="font-medium">{t("chain.clients.passes")}</p>
          <ul className="text-muted">
            {client.passes.map((pass) => (
              <li key={`${pass.name}-${pass.endsAt}`}>
                {t("chain.clients.passUses", { name: pass.name, count: pass.availableUses })}
                {pass.endsAt &&
                  ` · ${t("chain.clients.passEnds", { date: day(localDateOf(pass.endsAt, timeZone)) })}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {client.history.length > 0 && (
        <details>
          <summary className="cursor-pointer font-medium">{t("chain.clients.history")}</summary>
          <ul className="mt-1 text-muted">
            {client.history.map((visit, index) => (
              // a read-only list that is never reordered
              <li key={`${visit.date}-${index}`}>
                {day(visit.date)} · {visit.services.join(", ")} ·{" "}
                {t("chain.clients.with", { name: visit.staff })}
              </li>
            ))}
          </ul>
        </details>
      )}
    </article>
  );
}
