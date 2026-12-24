/**
 * The chain of centres linked to this one (owner only): each centre's address, what its key
 * lets this centre do and whether it answered last time. Pulling refreshes them from the other
 * centres. A centre opens in the browser; linking, unlinking and signing in there with the same
 * account are done on the web.
 */
import type { ChainCentre } from "@sob/contracts";
import { openUrl, resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { formatDateTime } from "../../format";
import { Card, Divider, EmptyState, failureText, Pill, Row } from "../../ui/kit";
import { Banner, Body, Loaded, type Message, SettingsPage, WebOnly } from "./parts";

function subtitle(centre: ChainCentre): string {
  if (centre.lastError) return t(`settings.chain.error.${centre.lastError}`);
  const seen = centre.lastSeenAt
    ? t("settings.chain.seen", {
        when: formatDateTime(centre.lastSeenAt, displayLocale(), timeZone()),
      })
    : t("settings.chain.neverSeen");
  return [centre.address, seen].filter(Boolean).join(" · ");
}

export function Chain() {
  const centres = resource(async () => (await requireApi().chain.centres()).centres);
  const refreshing = signal(false);
  const message = signal<Message | null>(null);

  async function refresh() {
    if (refreshing()) return;
    refreshing.set(true);
    message.set(null);
    try {
      centres.mutate((await requireApi().chain.refreshCentres()).centres);
    } catch (error) {
      message.set({ text: failureText(error), tone: "danger" });
    } finally {
      refreshing.set(false);
    }
  }

  async function open(centre: ChainCentre) {
    message.set(null);
    try {
      const { opened } = await openUrl(centre.url);
      if (!opened) message.set({ text: t("settings.chain.cannotOpen"), tone: "danger" });
    } catch {
      message.set({ text: t("settings.chain.cannotOpen"), tone: "danger" });
    }
  }

  return (
    <SettingsPage testID="settings-chain" title={t("settings.chain.title")}>
      <Loaded value={centres()} error={centres.error()} onRetry={centres.refetch}>
        {(list) => (
          <Body refreshing={refreshing()} onRefresh={() => void refresh()}>
            <Text class="px-1 text-sm text-muted-foreground">{t("settings.chain.lead")}</Text>
            <If when={message()}>{(m) => <Banner message={m()} />}</If>
            <If when={list().length > 0} else={<EmptyState title={t("settings.chain.empty")} />}>
              <Card>
                <Each of={list()}>
                  {(centre, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        testID={`chain-centre-${centre().id}`}
                        title={centre().name}
                        subtitle={subtitle(centre())}
                        trailing={
                          <Pill
                            label={
                              centre().lastError
                                ? t("settings.chain.failing")
                                : t("settings.chain.ok")
                            }
                            tone={centre().lastError ? "danger" : "success"}
                          />
                        }
                        onPress={() => void open(centre())}
                      />
                    </View>
                  )}
                </Each>
              </Card>
            </If>
            <WebOnly text={t("settings.chain.onWeb")} />
          </Body>
        )}
      </Loaded>
    </SettingsPage>
  );
}
