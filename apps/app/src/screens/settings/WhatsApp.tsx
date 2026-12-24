/**
 * The salon's WhatsApp Business connection: whether it is connected, which number, which
 * messages go by WhatsApp and how the latest ones went. Connecting goes through Meta's signup in
 * a browser and choosing templates needs room, so both are done on the web; disconnecting is
 * here, against the connection revision shown.
 */
import { whatsappKindSchema } from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { formatDateTime, sentenceCase } from "../../format";
import { ActionButton, Card, Divider, failureText, Pill, Row, SectionTitle } from "../../ui/kit";
import { Banner, Body, confirm, Fact, Loaded, type Message, SettingsPage, WebOnly } from "./parts";

const KINDS = whatsappKindSchema.options;

type DeliveryState =
  "pending" | "processing" | "sent" | "skipped" | "cancelled" | "failed" | "delivered" | "read";

export function WhatsApp() {
  const settings = resource(() => requireApi().admin.whatsapp.get());
  const deliveries = resource(() => requireApi().admin.whatsapp.deliveries());
  const busy = signal(false);
  const message = signal<Message | null>(null);

  async function disconnect() {
    const connection = settings()?.connection;
    if (!connection?.revision || busy()) return;
    const ok = await confirm(
      t("settings.whatsapp.disconnectTitle", { phone: connection.phone }),
      t("settings.whatsapp.disconnectMessage"),
      t("settings.whatsapp.disconnect"),
    );
    if (!ok) return;
    busy.set(true);
    message.set(null);
    try {
      const result = await requireApi().admin.whatsapp.disconnect({
        revision: connection.revision,
      });
      settings.mutate(result);
      message.set({ text: t("settings.whatsapp.disconnected"), tone: "success" });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      message.set({
        text:
          failureKind(error) === "conflict" ? t("settings.whatsapp.changed") : failureText(error),
        tone: "danger",
      });
      if (failureKind(error) === "conflict") settings.refetch();
    } finally {
      busy.set(false);
    }
  }

  const deliveryLabel = (state: DeliveryState) => t(`whatsapp.state.${state}`);

  return (
    <SettingsPage testID="settings-whatsapp" title={t("settings.whatsapp.title")}>
      <Loaded value={settings()} error={settings.error()} onRetry={settings.refetch}>
        {(data) => (
          <Body>
            <If
              when={data().connection}
              else={
                <View class="gap-3">
                  <Card class="gap-2 p-4">
                    <Pill label={t("settings.whatsapp.notConnected")} tone="neutral" />
                    <Text class="text-sm text-muted-foreground">
                      {data().setup
                        ? t("settings.whatsapp.connectOnWeb")
                        : t("settings.whatsapp.notSetUp")}
                    </Text>
                  </Card>
                </View>
              }
            >
              {(connection) => (
                <View class="gap-3">
                  <Card>
                    <View class="flex-row items-center justify-between gap-3 px-4 py-3">
                      <Text testID="whatsapp-phone" class="text-lg font-semibold text-foreground">
                        {connection().phone}
                      </Text>
                      <Pill label={t("settings.whatsapp.connected")} tone="success" />
                    </View>
                    <Divider />
                    <Fact
                      label={t("settings.whatsapp.coexistence")}
                      value={connection().coexistence ? t("settings.yes") : t("settings.no")}
                    />
                    <If when={connection().expiresAt}>
                      {(expires) => (
                        <View>
                          <Divider />
                          <Fact
                            label={t("settings.whatsapp.expires")}
                            value={sentenceCase(
                              formatDateTime(expires(), displayLocale(), timeZone()),
                            )}
                          />
                        </View>
                      )}
                    </If>
                  </Card>

                  <SectionTitle>{t("settings.whatsapp.messages")}</SectionTitle>
                  <Card>
                    <Each of={KINDS}>
                      {(kind, index) => (
                        <View>
                          <If when={index() > 0}>
                            <Divider />
                          </If>
                          <Row
                            title={t(`whatsapp.kind.${kind()}`)}
                            trailing={
                              connection().rules.some((rule) => rule.kind === kind()) ? (
                                <Pill label={t("settings.whatsapp.byWhatsapp")} tone="success" />
                              ) : (
                                <Pill label={t("settings.whatsapp.notByWhatsapp")} tone="neutral" />
                              )
                            }
                          />
                        </View>
                      )}
                    </Each>
                  </Card>
                  <WebOnly text={t("settings.whatsapp.rulesOnWeb")} />

                  <If when={message()}>{(m) => <Banner message={m()} />}</If>
                  <If
                    when={connection().revision}
                    else={<WebOnly text={t("settings.whatsapp.reviewOnWeb")} />}
                  >
                    <ActionButton
                      testID="whatsapp-disconnect"
                      tone="danger"
                      label={t("settings.whatsapp.disconnect")}
                      busy={busy()}
                      onPress={() => void disconnect()}
                    />
                  </If>
                </View>
              )}
            </If>

            <If when={!data().connection && message()}>
              <Banner message={message() as Message} />
            </If>

            <View>
              <SectionTitle>{t("settings.whatsapp.latest")}</SectionTitle>
              <Loaded value={deliveries()} error={deliveries.error()} onRetry={deliveries.refetch}>
                {(list) => (
                  <If
                    when={list().length > 0}
                    else={
                      <Text class="px-1 text-sm text-muted-foreground">
                        {t("settings.whatsapp.noDeliveries")}
                      </Text>
                    }
                  >
                    <Card>
                      <Each of={list().slice(0, 10)}>
                        {(item, index) => (
                          <View>
                            <If when={index() > 0}>
                              <Divider />
                            </If>
                            <Row
                              title={t(`whatsapp.kind.${item().kind}`)}
                              subtitle={[
                                formatDateTime(item().scheduledFor, displayLocale(), timeZone()),
                                item().lastError,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                              trailing={
                                <Pill
                                  label={deliveryLabel(item().delivery ?? item().status)}
                                  tone={
                                    item().status === "failed" || item().delivery === "failed"
                                      ? "danger"
                                      : item().status === "sent"
                                        ? "success"
                                        : "neutral"
                                  }
                                />
                              }
                            />
                          </View>
                        )}
                      </Each>
                    </Card>
                  </If>
                )}
              </Loaded>
            </View>
          </Body>
        )}
      </Loaded>
    </SettingsPage>
  );
}
