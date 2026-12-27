import { idSchema, permissionsFor } from "@sob/contracts";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { PageHeading } from "~/components/pages";
import {
  COMMERCE_REWARDS_TABS,
  COMMERCE_VIEWS,
  type CommerceRewardsTab,
  CommerceView,
  type CommerceViewName,
} from "~/features/admin/commerce/commerce-view";
import {
  type InventoryNavigation,
  parseInventoryNavigation,
} from "~/features/admin/commerce/inventory-navigation";
import { adminHead } from "~/features/admin/route-head";
import { useI18n } from "~/i18n/react";
export const Route = createFileRoute("/admin/commerce")({
  validateSearch: (
    search: Record<string, unknown>,
  ): InventoryNavigation & {
    view: CommerceViewName | "accounting";
    checkout?: string;
    bankPayment?: string;
    rewardClient?: string;
    giftCard?: string;
    rewardsTab?: CommerceRewardsTab;
  } => ({
    view:
      search.view === "accounting" || COMMERCE_VIEWS.includes(search.view as CommerceViewName)
        ? (search.view as CommerceViewName | "accounting")
        : "sale",
    ...(idSchema.safeParse(search.checkout).success
      ? {
          checkout: String(search.checkout),
          ...(idSchema.safeParse(search.bankPayment).success
            ? { bankPayment: String(search.bankPayment) }
            : {}),
        }
      : {}),
    ...(search.view === "rewards" && idSchema.safeParse(search.rewardClient).success
      ? { rewardClient: String(search.rewardClient) }
      : {}),
    ...(search.view === "rewards" && idSchema.safeParse(search.giftCard).success
      ? { giftCard: String(search.giftCard) }
      : {}),
    ...(search.view === "rewards" && COMMERCE_REWARDS_TABS.includes(search.rewardsTab as never)
      ? { rewardsTab: search.rewardsTab as CommerceRewardsTab }
      : {}),
    ...(search.view === "inventory" ? parseInventoryNavigation(search) : {}),
  }),
  // Financial reports and commissions live in Reports and Team; old links go straight there.
  beforeLoad: ({ search, context }) => {
    if (search.view !== "accounting" || !context.session) return;
    const { user, accessPreset } = context.session;
    if (permissionsFor(user.role, accessPreset).financialReports)
      throw redirect({
        to: "/admin/reports",
        search: { preset: "last30", section: "financial" },
        replace: true,
      });
    throw redirect({
      to: "/admin/staff",
      search: { section: "commissions", tab: "hours" },
      replace: true,
    });
  },
  head: adminHead("commerce.title"),
  component: SalesPage,
});
function SalesPage() {
  const { t } = useI18n();
  const { session } = Route.useRouteContext();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  if (!session) return null;
  const { readInventory } = permissionsFor(session.user.role, session.accessPreset);
  return (
    <div className="view-commerce">
      {search.view === "inventory" && readInventory ? (
        <PageHeading title={t("inventory.title")} />
      ) : search.view === "rewards" ? (
        <PageHeading title={t("rewards.title")} />
      ) : (
        <PageHeading title={t("commerce.title")} lead={t("commerce.lead")} />
      )}
      <CommerceView
        role={session.user.role}
        userId={session.user.id}
        staffId={session.staffId}
        accessPreset={session.accessPreset}
        view={search.view === "accounting" ? "sale" : search.view}
        checkoutId={search.checkout}
        bankPaymentId={search.bankPayment}
        rewardClientId={search.rewardClient}
        rewardsTab={search.rewardsTab}
        giftCardId={search.giftCard}
        onGiftCardChange={(id) =>
          void navigate({
            search: { view: "rewards", ...(id ? { giftCard: id } : {}) },
            replace: true,
          })
        }
        inventoryNavigation={search}
        onInventoryNavigation={(next, replace) =>
          void navigate({ search: { view: "inventory", ...next }, replace })
        }
        onViewChange={(view) => void navigate({ search: { view }, replace: false })}
        onCheckoutChange={(id) =>
          void navigate({
            search: { ...search, checkout: id ?? undefined, bankPayment: undefined },
            replace: !id,
          })
        }
      />
    </div>
  );
}
