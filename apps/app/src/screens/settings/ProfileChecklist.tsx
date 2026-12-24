/**
 * How complete the public profile is: photos, description, hours, prices, staff photos, address,
 * social links and amenities. Read-only; each item is fixed where it lives (mostly on the web).
 */
import type { ProfileCheck } from "@sob/contracts";
import { resource, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { Card, SectionTitle } from "../../ui/kit";

const LABELS = {
  photos: "settings.profile.check.photos",
  description: "settings.profile.check.description",
  hours: "settings.profile.check.hours",
  servicePrices: "settings.profile.check.servicePrices",
  staffPhotos: "settings.profile.check.staffPhotos",
  address: "settings.profile.check.address",
  socialLinks: "settings.profile.check.socialLinks",
  amenities: "settings.profile.check.amenities",
} as const satisfies Record<ProfileCheck, string>;

export function ProfileChecklist() {
  const completeness = resource(() =>
    requireApi()
      .admin.settings.profileCompleteness()
      .catch(() => null),
  );
  return (
    <View>
      <SectionTitle>
        {t("settings.profile.check.title", { percent: completeness()?.percent ?? 0 })}
      </SectionTitle>
      <Card class="gap-2 p-4">
        <View class="h-2 rounded-full bg-muted">
          <View
            class="h-2 rounded-full bg-primary"
            style={{ width: `${completeness()?.percent ?? 0}%` }}
          />
        </View>
        <Each of={completeness()?.items ?? []}>
          {(item) => (
            <View testID={`profile-check-${item().key}`} class="flex-row items-center gap-2">
              <Text
                class={`w-4 text-center ${item().done ? "text-accent-text" : "text-muted-foreground"}`}
              >
                {item().done ? "✓" : "○"}
              </Text>
              <Text class="flex-1 text-sm text-foreground">{t(LABELS[item().key])}</Text>
              <If when={item().target != null}>
                <Text class="text-sm text-muted-foreground">
                  {t("settings.profile.check.count", {
                    count: item().count ?? 0,
                    target: item().target ?? 0,
                  })}
                </Text>
              </If>
            </View>
          )}
        </Each>
      </Card>
    </View>
  );
}
