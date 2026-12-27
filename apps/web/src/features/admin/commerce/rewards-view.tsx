import type { CommerceMode } from "@sob/api-client";
import type { StaffAccessPreset, UserRole } from "@sob/contracts";
import { useState } from "react";
import { SelectField } from "~/components/ui/select-field";
import { useI18n } from "~/i18n/react";
import { GiftCardsView, type GiftNavigation } from "./gift-cards-view";
import { LoyaltyView } from "./loyalty-view";
import { PassesView } from "./passes-view";
import { StampCardsView } from "./stamp-cards-view";

type RewardsTab = "gift" | "packages" | "memberships" | "loyalty" | "stamps";

export function RewardsView(props: {
  mode: CommerceMode;
  role: UserRole;
  accessPreset?: StaffAccessPreset | null;
  clientId?: string | null;
  giftNavigation?: GiftNavigation;
  stampClientId?: string;
  initialTab?: RewardsTab;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<RewardsTab>(props.initialTab ?? "gift");
  const [openedStamps, setOpenedStamps] = useState(tab === "stamps");
  const tabs: { value: RewardsTab; label: string }[] = [
    { value: "gift", label: t("gift.title") },
    { value: "packages", label: t("pos.packages") },
    { value: "memberships", label: t("pos.memberships") },
    // The team runs points from Marketing and each client's record.
    ...(props.mode === "client" ? [{ value: "loyalty" as const, label: t("loyalty.title") }] : []),
    { value: "stamps", label: t("stamps.title") },
  ];
  const choose = (value: RewardsTab) => {
    if (value === "stamps") setOpenedStamps(true);
    setTab(value);
  };
  return (
    <div className="space-y-5">
      {/* One compact switcher: a segmented control on wide screens, a select on phones. */}
      <div className="rewards-switcher">
        <fieldset aria-label={t("rewards.title")} className="rewards-tabs">
          {tabs.map((item) => (
            <button
              type="button"
              key={item.value}
              aria-pressed={tab === item.value}
              onClick={() => choose(item.value)}
            >
              {item.label}
            </button>
          ))}
        </fieldset>
        <SelectField
          className="rewards-select"
          label={t("rewards.section")}
          value={tab}
          options={tabs}
          onChange={(value) => choose(value as RewardsTab)}
        />
      </div>
      {tab === "gift" ? (
        <GiftCardsView {...props} embedded />
      ) : tab === "packages" || tab === "memberships" ? (
        <PassesView
          key={tab}
          {...props}
          clientId={props.clientId ?? undefined}
          kind={tab === "packages" ? "package" : "membership"}
          embedded
        />
      ) : tab === "loyalty" ? (
        <LoyaltyView {...props} />
      ) : null}
      {openedStamps && (
        <div hidden={tab !== "stamps"}>
          <StampCardsView
            {...props}
            clientId={props.stampClientId ?? props.clientId}
            visible={tab === "stamps"}
          />
        </div>
      )}
    </div>
  );
}
