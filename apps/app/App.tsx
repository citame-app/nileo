/** Nileo for the salon's team (ADR 0033): sign-in, then the agenda, the inbox and settings. */
import "./assets/fonts";
import { effect, Image, lifecycle, mount, network, resource, Text, View } from "nsh";
import { t } from "nsh/i18n";
import brandIcon from "./assets/brand/launch.png";
import { account, refreshSession, restore } from "./src/auth/session";
import { loadPreferences } from "./src/data/preferences";
import { resumePush } from "./src/push/device";
import { Shell } from "./src/Shell";
import { refreshOpenNotices } from "./src/screens/Inbox";
import { SignIn } from "./src/screens/SignIn";
import { SignedOutNotice } from "./src/ui/Recovery";

function Splash() {
  return (
    <View class="flex-1 items-center justify-center bg-background">
      <Image src={brandIcon} class="mb-3 h-16 w-16" />
      <Text class="text-2xl font-display font-semibold text-foreground">Nileo</Text>
      <Text class="pt-2 text-sm text-muted-foreground">{t("common.loading")}</Text>
    </View>
  );
}

/**
 * Back from the background, or back online: checks the device with the server (a disconnected
 * device signs out, with the reason) and refreshes the inbox's count.
 */
async function catchUp(force: boolean) {
  if (!account()) return;
  if (await refreshSession(force)) void refreshOpenNotices();
}

export default function App() {
  const ready = resource(async () => {
    await loadPreferences();
    await restore();
    return true;
  });

  effect(() => {
    if (!account()) return;
    void resumePush();
    void refreshOpenNotices();
  });

  let wasAway = false;
  effect(() => {
    const state = lifecycle();
    if (state === "background") wasAway = true;
    else if (state === "active" && wasAway) {
      wasAway = false;
      void catchUp(false);
    }
  });

  let wasOffline = false;
  effect(() => {
    const online = network().online;
    if (!online) wasOffline = true;
    else if (wasOffline) {
      wasOffline = false;
      void catchUp(true);
    }
  });

  return (
    <If when={ready() && account() !== undefined} else={<Splash />}>
      <If
        when={account()}
        else={
          <View class="flex-1 bg-background">
            <SignedOutNotice />
            <SignIn />
          </View>
        }
      >
        <Shell />
      </If>
    </If>
  );
}

mount(App);
