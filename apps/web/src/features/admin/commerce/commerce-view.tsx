import { permissionsFor, type StaffAccessPreset, type UserRole } from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { SelectField } from "~/components/ui/select-field";
import { Sheet } from "~/components/ui/sheet";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { CashRegister } from "./cash-drawers";
import { CheckoutPanel } from "./checkout-panel";
import type { InventoryNavigation } from "./inventory-navigation";
import { InventoryView } from "./inventory-view";
import { PayoutsView } from "./payouts-view";
import { PointOfSale, type PosPreset } from "./point-of-sale";
import { RewardsView } from "./rewards-view";
import { Transactions } from "./transactions";

/** Sections of "Gifts and passes" a link can open directly. */
export const COMMERCE_REWARDS_TABS = ["gift", "packages", "memberships"] as const;
export type CommerceRewardsTab = (typeof COMMERCE_REWARDS_TABS)[number];

export const COMMERCE_VIEWS = [
  "sale",
  "transactions",
  "cash",
  "inventory",
  "payouts",
  "rewards",
] as const;
export type CommerceViewName = (typeof COMMERCE_VIEWS)[number];

export function CommerceView({
  role,
  accessPreset,
  userId,
  staffId,
  view,
  onViewChange,
  checkoutId,
  bankPaymentId,
  rewardClientId,
  rewardsTab,
  giftCardId,
  onGiftCardChange,
  onCheckoutChange,
  inventoryNavigation,
  onInventoryNavigation,
}: {
  role: UserRole;
  userId?: string;
  staffId?: string | null;
  accessPreset?: StaffAccessPreset | null;
  view?: CommerceViewName;
  onViewChange?: (view: CommerceViewName) => void;
  checkoutId?: string;
  bankPaymentId?: string;
  rewardClientId?: string;
  rewardsTab?: CommerceRewardsTab;
  giftCardId?: string;
  onGiftCardChange?: (id?: string) => void;
  onCheckoutChange?: (id: string | null) => void;
  inventoryNavigation?: InventoryNavigation;
  onInventoryNavigation?: (navigation: InventoryNavigation, replace?: boolean) => void;
}) {
  const { t } = useI18n();
  const permissions = permissionsFor(role, accessPreset);
  const viewerScope = JSON.stringify([userId, staffId, role, accessPreset]);
  const [localView, setLocalView] = useState<CommerceViewName>("sale");
  const [localSelected, setLocalSelected] = useState<string | null>(null);
  const [chosenBenefitsTab, setBenefitsTab] = useState<CommerceRewardsTab>("gift");
  const benefitsTab = giftCardId ? "gift" : (rewardsTab ?? chosenBenefitsTab);
  const [salePreset, setSalePreset] = useState<PosPreset>();
  const requested = view ?? localView;
  const unavailable =
    (requested === "cash" && !permissions.manageCash) ||
    (requested === "inventory" && !permissions.readInventory) ||
    (requested === "payouts" && !permissions.financialReports);
  const active = unavailable ? "sale" : requested;
  // Mount on first use, then keep the basket alive while visiting other sections.
  const [visitedSale, setVisitedSale] = useState(false);
  useEffect(() => {
    if (active === "sale") setVisitedSale(true);
  }, [active]);
  const mountSale = active === "sale" || visitedSale;
  const selected = checkoutId ?? localSelected;
  const navigate = (next: CommerceViewName) => {
    if (onViewChange) onViewChange(next);
    else setLocalView(next);
  };
  const open = (id: string | null) => {
    if (onCheckoutChange) onCheckoutChange(id);
    else setLocalSelected(id);
  };
  const sales = useQuery({
    queryKey: ["commerce", "sales"],
    enabled: mountSale,
    queryFn: () => api().commerce.list({ pageSize: 100 }),
  });
  const entries: { value: CommerceViewName; label: string }[] = [
    { value: "sale", label: t("pos.sale") },
    { value: "transactions", label: t("pos.transactions") },
    ...(permissions.manageCash ? [{ value: "cash" as const, label: t("pos.registers") }] : []),
    ...(permissions.financialReports
      ? [{ value: "payouts" as const, label: t("payouts.title") }]
      : []),
  ];
  return (
    <div className="commerce-workbench">
      {/* Inventory and gifts have their own entry in the main navigation and their own tabs. */}
      {active !== "inventory" && active !== "rewards" && (
        // Phones pick the section from a select: the only tab strip left is the one of the section.
        <nav className="commerce-sections" aria-label={t("commerce.title")}>
          <div className="commerce-section-nav">
            {entries.map((entry) => (
              <button
                type="button"
                key={entry.value}
                aria-pressed={active === entry.value}
                onClick={() => navigate(entry.value)}
              >
                {entry.label}
              </button>
            ))}
          </div>
          <SelectField
            className="commerce-section-select"
            label={t("commerce.title")}
            hideLabel
            value={active}
            options={entries}
            onChange={(value) => navigate(value as CommerceViewName)}
          />
        </nav>
      )}
      {mountSale && (
        <div hidden={active !== "sale"}>
          <PointOfSale
            role={role}
            accessPreset={accessPreset}
            viewerScope={viewerScope}
            sales={sales.data?.checkouts ?? []}
            onCreated={(id) => open(id)}
            preset={salePreset}
            onBenefits={(tab) => {
              setBenefitsTab(tab);
              navigate("rewards");
            }}
            onManageInventory={permissions.readInventory ? () => navigate("inventory") : undefined}
          />
        </div>
      )}
      {active === "transactions" && <Transactions onOpen={(id) => open(id)} />}
      {active === "cash" && permissions.manageCash && <CashRegister />}
      {active === "payouts" && permissions.financialReports && <PayoutsView />}
      {active === "inventory" && permissions.readInventory && (
        <InventoryView
          role={role}
          accessPreset={accessPreset}
          userId={userId}
          navigation={inventoryNavigation}
          onNavigation={onInventoryNavigation}
          onSell={(product) => {
            setSalePreset({ key: crypto.randomUUID(), product });
            navigate("sale");
          }}
        />
      )}
      {active === "rewards" && (
        <RewardsView
          key={rewardClientId ?? `${benefitsTab}:${giftCardId ?? ""}`}
          initialTab={rewardClientId ? "stamps" : benefitsTab}
          stampClientId={rewardClientId}
          giftNavigation={
            onGiftCardChange ? { cardId: giftCardId, setCard: onGiftCardChange } : undefined
          }
          mode="admin"
          role={role}
          accessPreset={accessPreset}
        />
      )}
      <Sheet
        open={Boolean(selected)}
        onOpenChange={(value) => {
          if (!value) open(null);
        }}
        title={t("commerce.receipt")}
        size="lg"
      >
        {selected && (
          <CheckoutPanel
            key={JSON.stringify([selected, viewerScope])}
            viewerScope={viewerScope}
            id={selected}
            mode="admin"
            role={role}
            bankPaymentId={bankPaymentId}
            onReplaced={(id) => open(id)}
          />
        )}
      </Sheet>
    </div>
  );
}
