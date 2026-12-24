/**
 * Signing in: the salon's Nileo address, then its own sign-in page in the system's browser
 * sheet (passwords, passkeys and 2FA stay on the web), which hands back a code the app trades for
 * a device link.
 */
import { Image, platform, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { t } from "nsh/i18n";
import brandIcon from "../../assets/brand/launch.png";
import { cancelSignIn, lastServer, SignInError, signIn } from "../auth/session";
import { normalizeServer } from "../config";
import { ActionButton, Screen } from "../ui/kit";

export function SignIn() {
  const address = signal("");
  const busy = signal(false);
  const message = signal<string | null>(null);
  void lastServer().then((server) => {
    if (server && !address()) address.set(server.replace(/^https:\/\//, ""));
  });

  const isDesktop = ["macos", "windows", "linux"].includes(platform.os);

  async function submit() {
    const server = normalizeServer(address());
    if (!server) {
      message.set(t("signIn.invalidAddress"));
      return;
    }
    message.set(null);
    busy.set(true);
    try {
      await signIn(server);
    } catch (error) {
      const reason = error instanceof SignInError ? error.reason : "server";
      if (reason !== "cancelled") message.set(t(`signIn.errors.${reason}`));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Screen>
      <Scroll class="flex-1" contentClass="grow justify-center px-6 py-12">
        <View class="w-full max-w-sm gap-8 self-center">
          <View class="items-center gap-3">
            <Image src={brandIcon} class="h-16 w-16" />
            <Text testID="sign-in-title" class="text-3xl font-display font-semibold text-foreground">Nileo</Text>
            <Text class="text-center text-base text-muted-foreground">{t("signIn.subtitle")}</Text>
          </View>

          <View class="gap-2">
            <Text class="text-sm font-semibold text-foreground">{t("signIn.address")}</Text>
            <Input
              testID="server"
              value={address()}
              onChange={(event) => address.set(event.value)}
              placeholder={t("signIn.addressPlaceholder")}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="go"
              onSubmit={() => void submit()}
              readonly={busy()}
              accessibilityLabel={t("signIn.address")}
              class="h-12 rounded-(--radius-lg) border border-input bg-card px-4 text-base text-foreground placeholder:text-muted-foreground focus:border-ring"
            />
            <Text class="text-xs text-muted-foreground">{t("signIn.addressHint")}</Text>
          </View>

          <If when={message()}>
            <View
              class="rounded-(--radius-lg) bg-danger-soft p-3"
              accessibilityLiveRegion="assertive"
            >
              <Text class="text-sm text-danger-fg">{message()}</Text>
            </View>
          </If>

          <View class="gap-3">
            <ActionButton
              testID="sign-in"
              label={t("signIn.continue")}
              busy={busy()}
              onPress={() => void submit()}
            />
            <If when={busy() && isDesktop}>
              <View class="gap-2">
                <Text class="text-center text-sm text-muted-foreground">
                  {t("signIn.waitingBrowser")}
                </Text>
                <ActionButton
                  tone="ghost"
                  label={t("common.cancel")}
                  onPress={() => void cancelSignIn()}
                />
              </View>
            </If>
          </View>
        </View>
      </Scroll>
    </Screen>
  );
}
