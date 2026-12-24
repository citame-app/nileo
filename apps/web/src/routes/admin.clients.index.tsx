import { permissionsFor } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { PageHeading } from "~/components/pages";
import { Button } from "~/components/ui/button";
import { ClientTransfer } from "~/features/admin/clients/client-transfer";
import { ClientsView } from "~/features/admin/clients/clients-view";
import { NewClient } from "~/features/admin/clients/new-client";
import { searchToQuery, validateClientsSearch } from "~/features/admin/clients/search";
import { adminHead } from "~/features/admin/route-head";
import { useI18n } from "~/i18n/react";
import { clientsQuery } from "~/lib/admin-queries";
import { formatNumber } from "~/lib/format";

export const Route = createFileRoute("/admin/clients/")({
  validateSearch: validateClientsSearch,
  head: adminHead("clients.title"),
  component: ClientsPage,
});

function ClientsPage() {
  const { t, locale } = useI18n();
  const search = Route.useSearch();
  const { session } = Route.useRouteContext();
  const navigate = useNavigate({ from: Route.fullPath });
  const total = useQuery(clientsQuery(searchToQuery(search))).data?.total;
  const [newRequest, setNewRequest] = useState(0);
  const [importRequest, setImportRequest] = useState(0);
  const can = session ? permissionsFor(session.user.role, session.accessPreset) : null;
  return (
    <div className="view-clients">
      <PageHeading
        title={
          total === undefined
            ? t("clients.title")
            : t("clients.titleCount", { count: formatNumber(total, locale) })
        }
        lead={t("clients.lead")}
      />
      {(can?.editClients || can?.deleteClients) && (
        <div className="mb-4 flex flex-wrap items-start gap-3">
          {can.editClients && (
            <NewClient
              openRequest={newRequest}
              invite={can.editCatalog ? { consent: can.deleteClients } : undefined}
              onCreated={(client) =>
                void navigate({ to: "/admin/clients/$id", params: { id: client.id } })
              }
            />
          )}
          {can.deleteClients && (
            <details className="clients-tools min-w-0 flex-1">
              <summary>{t("clients.tools")}</summary>
              <div className="mt-3">
                <ClientTransfer search={search.q} openRequest={importRequest} />
              </div>
            </details>
          )}
        </div>
      )}
      <ClientsView
        search={search}
        canImport={Boolean(can?.editClients)}
        emptyActions={
          can?.editClients || can?.deleteClients ? (
            <>
              {can.editClients && (
                <Button onClick={() => setNewRequest((n) => n + 1)}>{t("pos.newCustomer")}</Button>
              )}
              {can.deleteClients && (
                <Button variant="secondary" onClick={() => setImportRequest((n) => n + 1)}>
                  {t("clients.empty.import")}
                </Button>
              )}
            </>
          ) : undefined
        }
        onSearchChange={(next) => void navigate({ search: next, replace: true })}
        onComposeCampaign={
          can?.editCatalog
            ? (campaign) => void navigate({ to: "/admin/marketing", search: { campaign } })
            : undefined
        }
        onOpenClient={(id) => void navigate({ to: "/admin/clients/$id", params: { id } })}
      />
    </div>
  );
}
