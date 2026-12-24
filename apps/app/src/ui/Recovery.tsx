/**
 * How the app keeps going when something goes wrong around the screens: a page that crashed
 * (`RouteBoundary`), no network or no answer from the salon's Nileo (`ConnectionBanner`), and
 * the reason the app signed itself out (`SignedOutNotice`).
 */
import type { JSX } from "nsh";
import { ErrorBoundary, network, signal, Text, View } from "nsh";
import { Button, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { clockSkewed, refreshSession, serverReachable, signedOutReason } from "../auth/session";
import { ActionButton, PAGE_HEADER, PageTitle, Screen } from "./kit";

/** The page shown instead of one that threw while rendering: try it again, or leave it. */
export function RouteCrash(props: { onRetry: () => void; onBack?: () => void }) {
  return (
    <NavPage
      testID="route-crash"
      headerTitle={<PageTitle>Nileo</PageTitle>}
      headerClass={PAGE_HEADER}
      header={
        <View class="border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">Nileo</Text>
        </View>
      }
    >
      <Screen class="items-center justify-center px-8">
        <View class="w-full max-w-sm items-center gap-3" accessibilityLiveRegion="polite">
          <Text class="text-center text-lg font-semibold text-foreground">
            {t("platform.crash.title")}
          </Text>
          <Text class="text-center text-sm text-muted-foreground">
            {t("platform.crash.message")}
          </Text>
          <View class="w-full gap-2 pt-3">
            <ActionButton testID="crash-retry" label={t("common.retry")} onPress={props.onRetry} />
            <If when={props.onBack}>
              <ActionButton
                testID="crash-back"
                tone="secondary"
                label={t("platform.crash.back")}
                onPress={() => props.onBack?.()}
              />
            </If>
          </View>
        </View>
      </Screen>
    </NavPage>
  );
}

/**
 * Its children, or `RouteCrash` once they threw: "retry" renders them again, "back" (when the
 * page is not the first of its stack) leaves it. The error goes to the log, never to the screen.
 */
export function RouteBoundary(props: { onBack?: () => void; children?: JSX.Element }) {
  return (
    <ErrorBoundary
      fallback={(error, reset) => {
        console.error("page crashed", error);
        return <RouteCrash onRetry={reset} onBack={props.onBack} />;
      }}
    >
      {props.children}
    </ErrorBoundary>
  );
}

/**
 * A strip over the signed-in app while the device is offline, online but without an answer from
 * the salon's Nileo, or refused because its clock is off (with a retry). Nothing shows while all
 * is well.
 */
export function ConnectionBanner() {
  const checking = signal(false);
  const offline = () => !network().online;

  async function retry() {
    if (checking()) return;
    checking.set(true);
    try {
      await refreshSession(true);
    } finally {
      checking.set(false);
    }
  }

  return (
    <If when={offline() || !serverReachable() || clockSkewed()}>
      <View
        testID="connection-banner"
        role="alert"
        accessibilityLiveRegion="polite"
        class="min-h-11 flex-row items-center gap-3 bg-warning-soft px-4 py-2"
      >
        <Text class="flex-1 text-sm text-warning-fg">
          {offline()
            ? t("platform.offline")
            : clockSkewed()
              ? t("platform.clockSkewed")
              : t("platform.unreachable")}
        </Text>
        <If when={!offline()}>
          <Button
            testID="connection-retry"
            onPress={() => void retry()}
            disabled={checking()}
            class="min-h-11 justify-center rounded-(--radius-md) px-3 active:opacity-70 disabled:opacity-50"
          >
            <Text class="text-sm font-semibold text-warning-fg">
              {checking() ? t("platform.checking") : t("common.retry")}
            </Text>
          </Button>
        </If>
      </View>
    </If>
  );
}

/** Over the sign-in screen: why the app signed itself out, when it did. */
export function SignedOutNotice() {
  return (
    <If when={signedOutReason()}>
      {(reason) => (
        <View
          testID="signed-out-notice"
          role="alert"
          class="bg-warning-soft px-5 py-3"
          accessibilityLiveRegion="polite"
        >
          <Text class="text-center text-sm text-warning-fg">
            {reason() === "no_access"
              ? t("platform.signedOut.noAccess")
              : t("platform.signedOut.revoked")}
          </Text>
        </View>
      )}
    </If>
  );
}
