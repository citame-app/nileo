import { createFileRoute, redirect } from "@tanstack/react-router";
import { CLIENT_POLL_MS, Conversation } from "~/features/messages/conversation";
import { createTranslator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { pageMeta } from "~/lib/seo";

export const Route = createFileRoute("/account/messages")({
  beforeLoad: ({ context }): void => {
    if (context.session && context.session.user.role !== "client")
      throw redirect({ to: "/admin/messages" });
  },
  head: ({ match }) => {
    const { locale, salon } = match.context;
    const t = createTranslator(locale);
    return {
      meta: pageMeta({
        title: t("messages.title"),
        description: t("messages.clientLead"),
        siteName: salon.name,
        locale,
        noindex: true,
      }),
    };
  },
  component: AccountMessages,
});

function AccountMessages() {
  const { t } = useI18n();
  return (
    <section className="space-y-4" aria-label={t("messages.title")}>
      <p className="text-muted">{t("messages.clientLead")}</p>
      <Conversation
        viewer="client"
        queryKey={["messages", "mine"]}
        load={(signal) => api().messages.mine(signal)}
        send={(input) => api().messages.sendMine(input)}
        markRead={() => api().messages.readMine()}
        pollMs={CLIENT_POLL_MS}
      />
    </section>
  );
}
