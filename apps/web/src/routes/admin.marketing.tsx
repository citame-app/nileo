import { loyaltyPolicyQueryKey } from "@sob/api-client";
import { idSchema, permissionsFor } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { PageHeading } from "~/components/pages";
import { BookingLinks } from "~/features/acquisition/booking-links";
import { SocialCreative } from "~/features/acquisition/social-creative";
import { ClientTransfer } from "~/features/admin/clients/client-transfer";
import { LoyaltyView } from "~/features/admin/commerce/loyalty-view";
import { PeakPricesView } from "~/features/admin/commerce/peak-prices-view";
import { PromotionsView } from "~/features/admin/commerce/promotions-view";
import { adminHead } from "~/features/admin/route-head";
import { CampaignsView, MarketingResults } from "~/features/marketing/campaigns";
import { MessageUsage } from "~/features/marketing/message-usage";
import type { TranslationKey } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney, formatNumber } from "~/lib/format";

const SECTIONS = [
  "overview",
  "campaigns",
  "social",
  "links",
  "promotions",
  "peak",
  "loyalty",
  "clients",
] as const;
type Section = (typeof SECTIONS)[number];

export const Route = createFileRoute("/admin/marketing")({
  validateSearch: (raw: Record<string, unknown>): { campaign?: string; tab?: Section } => {
    const campaign = idSchema.safeParse(raw.campaign);
    const tab = SECTIONS.find((value) => value === raw.tab);
    return {
      ...(campaign.success ? { campaign: campaign.data } : {}),
      ...(tab && tab !== "overview" ? { tab } : {}),
    };
  },
  head: adminHead("pos.marketing"),
  component: MarketingPage,
});

function MarketingPage() {
  const { t } = useI18n();
  const { salon, session } = Route.useRouteContext();
  const { campaign, tab } = Route.useSearch();
  const navigate = useNavigate({ from: "/admin/marketing" });
  // The open tab lives in the URL (?tab=) so a section can be linked and survives a reload.
  const section: Section = tab ?? (campaign ? "campaigns" : "overview");
  const [visited, setVisited] = useState(() => new Set<string>(["overview", section]));
  if (!session) return null;
  const permissions = permissionsFor(session.user.role, session.accessPreset);
  const items: { value: Section; label: string }[] = [
    { value: "overview", label: t("pos.overview") },
    ...(permissions.editCatalog
      ? [{ value: "campaigns" as const, label: t("marketing.campaigns") }]
      : []),
    { value: "promotions", label: t("promotions.title") },
    ...(permissions.editCatalog ? [{ value: "peak" as const, label: t("peakPrices.title") }] : []),
    { value: "loyalty", label: t("loyalty.title") },
    { value: "social", label: t("social.title") },
    { value: "links", label: t("acquisition.title") },
    ...(permissions.deleteClients
      ? [{ value: "clients" as const, label: t("pos.importClients") }]
      : []),
  ];
  const choose = (value: Section) => {
    setVisited((current) => new Set([...current, value]));
    void navigate({
      search: (previous) => {
        const { tab: _tab, ...rest } = previous;
        return value === "overview" ? rest : { ...rest, tab: value };
      },
    });
  };
  return (
    <div className="view-marketing">
      <PageHeading title={t("pos.marketing")} lead={t("pos.marketingLead")} />
      <nav className="commerce-section-nav" aria-label={t("pos.marketing")}>
        {items.map((item) => (
          <button
            type="button"
            key={item.value}
            aria-pressed={section === item.value}
            onClick={() => choose(item.value)}
          >
            {item.label}
          </button>
        ))}
      </nav>
      {section === "overview" && (
        <div className="space-y-6">
          <MarketingStatus
            viewerId={session.user.id}
            campaigns={permissions.editCatalog}
            onOpen={choose}
          />
          {permissions.editCatalog && <MarketingResults viewerId={session.user.id} />}
          {permissions.editCatalog && <MessageUsage />}
        </div>
      )}
      {(visited.has("campaigns") || section === "campaigns") && permissions.editCatalog && (
        <div hidden={section !== "campaigns"}>
          <CampaignsView
            key={session.user.id}
            viewerId={session.user.id}
            isOwner={session.user.role === "owner"}
            openCampaignId={campaign}
          />
        </div>
      )}
      {(visited.has("social") || section === "social") && (
        <div hidden={section !== "social"}>
          <SocialCreative salonName={salon.name} />
        </div>
      )}
      {(visited.has("links") || section === "links") && (
        <div hidden={section !== "links"}>
          <BookingLinks salonName={salon.name} />
        </div>
      )}
      {(visited.has("promotions") || section === "promotions") && (
        <div hidden={section !== "promotions"}>
          <PromotionsView
            onPeakPrices={permissions.editCatalog ? () => choose("peak") : undefined}
          />
        </div>
      )}
      {(visited.has("peak") || section === "peak") && permissions.editCatalog && (
        <div hidden={section !== "peak"}>
          <PeakPricesView />
        </div>
      )}
      {(visited.has("loyalty") || section === "loyalty") && (
        <div hidden={section !== "loyalty"}>
          <LoyaltyView mode="admin" role={session.user.role} accessPreset={session.accessPreset} />
        </div>
      )}
      {(visited.has("clients") || section === "clients") && permissions.deleteClients && (
        <div hidden={section !== "clients"}>
          <h2 className="mb-4 text-heading">{t("pos.importClients")}</h2>
          <ClientTransfer />
        </div>
      )}
    </div>
  );
}

/** One card per tool that has a state: whether it is on, and what it achieved. */
function MarketingStatus({
  viewerId,
  campaigns,
  onOpen,
}: {
  viewerId: string;
  campaigns: boolean;
  onOpen: (section: Section) => void;
}) {
  const { t, locale } = useI18n();
  const overview = useQuery({
    queryKey: ["marketing", "overview", viewerId],
    queryFn: () => api().marketing.overview(),
    enabled: campaigns,
  });
  const promotions = useQuery({
    queryKey: ["rewards", "promotions", 1, ""],
    queryFn: () => api().rewards.promotions(1, ""),
  });
  const policy = useQuery({
    queryKey: loyaltyPolicyQueryKey,
    queryFn: ({ signal }) => api().rewards.policy(signal),
  });
  const activePromotions = promotions.data?.promotions.filter((p) => p.active) ?? [];
  const cards: {
    section: Section;
    title: TranslationKey;
    active: boolean | undefined;
    status: string | undefined;
    result: string | undefined;
  }[] = [
    ...(campaigns
      ? [
          {
            section: "campaigns" as const,
            title: "marketing.campaigns" as const,
            active: overview.data ? overview.data.totals.active > 0 : undefined,
            status: overview.data
              ? t("marketing.status.activeCount", { count: overview.data.totals.active })
              : undefined,
            result: overview.data
              ? t("marketing.status.campaignResult", {
                  sent: formatNumber(overview.data.totals.sent, locale),
                  appointments: formatNumber(overview.data.totals.appointments, locale),
                  revenue: formatMoney(overview.data.totals.netCents, "EUR", locale),
                })
              : undefined,
          },
        ]
      : []),
    {
      section: "promotions",
      title: "promotions.title",
      active: promotions.data ? activePromotions.length > 0 : undefined,
      status: promotions.data
        ? t("marketing.status.activeCount", { count: activePromotions.length })
        : undefined,
      result: promotions.data
        ? t("marketing.status.promotionResult", {
            uses: formatNumber(
              activePromotions.reduce((sum, p) => sum + p.usedCount, 0),
              locale,
            ),
          })
        : undefined,
    },
    {
      section: "loyalty",
      title: "loyalty.title",
      active: policy.data?.enabled,
      status: policy.data
        ? t(policy.data.enabled ? "marketing.status.on" : "marketing.status.off")
        : undefined,
      result: policy.data
        ? t(policy.data.enabled ? "pos.loyaltyHelp" : "marketing.status.loyaltyOff")
        : undefined,
    },
  ];
  return (
    <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label={t("pos.overview")}>
      {cards.map((card) => (
        <li key={card.section}>
          <button
            type="button"
            className="marketing-tool w-full"
            onClick={() => onOpen(card.section)}
          >
            <span className="flex w-full flex-wrap items-center justify-between gap-2">
              <strong>{t(card.title)}</strong>
              {card.status && (
                <span
                  className={
                    card.active
                      ? "rounded-full bg-success-soft px-2.5 py-0.5 text-xs font-semibold text-success-fg"
                      : "rounded-full bg-sunken px-2.5 py-0.5 text-xs font-semibold text-muted"
                  }
                >
                  {card.status}
                </span>
              )}
            </span>
            <span>{card.result ?? t("admin.loading")}</span>
            <span className="marketing-tool-action">{t("admin.open")}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
