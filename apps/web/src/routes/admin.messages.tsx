import { idSchema } from "@sob/contracts";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PageHeading } from "~/components/pages";
import { adminHead } from "~/features/admin/route-head";
import { MessageInbox } from "~/features/messages/inbox";
import { useI18n } from "~/i18n/react";

export const Route = createFileRoute("/admin/messages")({
  validateSearch: (raw: Record<string, unknown>): { client?: string } => {
    const client = idSchema.safeParse(raw.client);
    return client.success ? { client: client.data } : {};
  },
  head: adminHead("messages.title"),
  component: MessagesPage,
});

function MessagesPage() {
  const { t } = useI18n();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  return (
    <div className="view-messages">
      <PageHeading title={t("messages.title")} lead={t("messages.lead")} />
      <MessageInbox
        selected={search.client}
        onSelect={(client) => void navigate({ search: client ? { client } : {} })}
      />
    </div>
  );
}
