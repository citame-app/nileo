/** The notifications section of "More": this device on or off, and which notices reach it. */
import type { PushPreferences } from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { AppSettings } from "nsh/mobile";
import { api } from "../data/api";
import { isOwner } from "../data/workspace";
import { ActionButton, Card, Divider, failureText } from "../ui/kit";
import { Toggle } from "../ui/Toggle";
import { disablePush, type EnableResult, enablePush, pushAvailable, pushEnabled } from "./device";

export { disablePush as unregisterPush } from "./device";

type Kind = keyof PushPreferences["kinds"];

export function NotificationSettings() {
  const available = resource(() => pushAvailable());
  const preferences = resource(api, (client) => client.push.preferences());
  const busy = signal(false);
  const notice = signal<EnableResult | "failed" | null>(null);
  const failure = signal<string | null>(null);

  async function toggleDevice(on: boolean) {
    busy.set(true);
    notice.set(null);
    failure.set(null);
    try {
      if (on) {
        const result = await enablePush();
        notice.set(result === "enabled" ? null : result);
      } else await disablePush();
    } catch (error) {
      failure.set(failureText(error));
    } finally {
      busy.set(false);
    }
  }

  async function toggleKind(kind: Kind, on: boolean) {
    const client = api();
    const current = preferences();
    if (!client || !current) return;
    // Shown at once; the server's answer replaces it.
    preferences.mutate({ kinds: { ...current.kinds, [kind]: on } });
    try {
      preferences.mutate(await client.push.savePreferences({ kinds: { [kind]: on } }));
    } catch (error) {
      preferences.mutate(current);
      failure.set(failureText(error));
    }
  }

  const noticeText = () => {
    switch (notice()) {
      case "denied":
        return t("push.denied");
      case "unavailable":
        return t("push.unavailable");
      case "server_off":
        return isOwner() ? t("push.serverOffOwner") : t("push.serverOff");
      default:
        return null;
    }
  };

  const kinds: readonly { kind: Kind; label: () => string }[] = [
    { kind: "new", label: () => t("push.kindNew") },
    { kind: "rescheduled", label: () => t("push.kindRescheduled") },
    { kind: "cancelled", label: () => t("push.kindCancelled") },
  ];

  return (
    <View class="gap-3">
      <Card>
        <Toggle
          testID="push-device"
          label={t("push.thisDevice")}
          hint={available() === false ? t("push.unavailable") : t("push.thisDeviceHint")}
          checked={pushEnabled()}
          disabled={busy() || available() === false}
          onChange={(on) => void toggleDevice(on)}
        />
        <If when={pushEnabled() ? preferences() : undefined}>
          {(current) => (
            <View>
              <Each of={kinds}>
                {(entry) => (
                  <View>
                    <Divider />
                    <Toggle
                      label={entry().label()}
                      checked={current().kinds[entry().kind]}
                      onChange={(on) => void toggleKind(entry().kind, on)}
                    />
                  </View>
                )}
              </Each>
            </View>
          )}
        </If>
      </Card>
      <If when={noticeText() || failure()}>
        <View class="gap-2 rounded-(--radius-lg) bg-warning-soft p-3">
          <Text class="text-sm text-warning-fg">{noticeText() ?? failure()}</Text>
          <If when={notice() === "denied"}>
            <ActionButton
              tone="secondary"
              label={t("push.openSettings")}
              onPress={() => void AppSettings.open().catch(() => undefined)}
            />
          </If>
        </View>
      </If>
    </View>
  );
}
