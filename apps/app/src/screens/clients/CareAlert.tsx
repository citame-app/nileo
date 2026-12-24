/**
 * The warning the team sees before treating or charging a client: the general precautions of the
 * care record (allergies, medication, pregnancy…) and the body notes marked as precautions. Care
 * data is health information: it loads only with client-directory access and shows nothing when
 * there is nothing to warn about (or it cannot be read).
 */
import { careWarnings, hasCareWarnings } from "@sob/contracts";
import { resource, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";

export function CareAlert(props: { clientId: string | null | undefined; class?: string }) {
  const warnings = resource(
    () => (props.clientId && permissions()?.clients ? props.clientId : null),
    async (id) => {
      try {
        const found = careWarnings(await requireApi().admin.clients.care(id));
        return hasCareWarnings(found) ? found : null;
      } catch {
        return null;
      }
    },
  );
  return (
    <If when={warnings()}>
      {(found) => (
        <View
          testID="care-alert"
          role="alert"
          accessibilityLiveRegion="polite"
          class={`gap-1.5 rounded-(--radius-lg) border border-danger-fg bg-danger-soft p-3 ${props.class ?? ""}`}
        >
          <Text class="text-sm font-semibold text-danger-fg">{t("clients.careAlert.title")}</Text>
          <If when={found().alerts}>
            <Text class="text-base text-danger-fg">{found().alerts}</Text>
          </If>
          <Each of={found().precautions}>
            {(precaution) => <Text class="text-sm text-danger-fg">• {precaution()}</Text>}
          </Each>
        </View>
      )}
    </If>
  );
}
