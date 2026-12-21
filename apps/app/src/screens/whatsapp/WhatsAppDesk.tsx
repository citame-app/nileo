/**
 * The owner's WhatsApp desk, opened from Messages: whether the salon's WhatsApp Business number is
 * connected, which automatic messages go by WhatsApp (with their Meta template) and how the latest
 * sends went. Clients cannot write to the salon by WhatsApp through Nileo, so the desk only reads;
 * the connection itself is managed in Settings.
 */
import { resource, Scroll, Text, View } from "nsh";
import { Button, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { type Api, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { isOwner, timeZone } from "../../data/workspace";
import { formatDateTime } from "../../format";
import {
  Card,
  Divider,
  ErrorState,
  Loading,
  Pill,
  type PillTone,
  Row,
  SectionTitle,
} from "../../ui/kit";

type Desk = Awaited<ReturnType<Api["admin"]["whatsapp"]["desk"]>>;
type Delivery = Desk["deliveries"][number];
type Kind = Delivery["kind"];

/** What a send's pill says: Meta's delivery state when known, else the job's own status. */
export function deliveryState(delivery: Delivery): { label: string; tone: PillTone } {
  if (delivery.uncertain) return { label: t("whatsapp.state.uncertain"), tone: "warning" };
  const state = delivery.delivery ?? delivery.status;
  const tone: PillTone =
    state === "failed"
      ? "danger"
      : state === "read" || state === "delivered" || state === "sent"
        ? "success"
        : state === "skipped" || state === "cancelled"
          ? "neutral"
          : "accent";
  return { label: t(`whatsapp.state.${state}`), tone };
}

const kindLabel = (kind: Kind) => t(`whatsapp.kind.${kind}`);

/** The entry in Messages that opens the desk; owners only. */
export function WhatsAppDeskEntry(props: { onOpen: () => void }) {
  return (
    <If when={isOwner()}>
      <View class="px-4 pt-3">
        <Card>
          <Row
            testID="open-whatsapp-desk"
            title={t("whatsapp.title")}
            subtitle={t("whatsapp.entryHint")}
            onPress={props.onOpen}
          />
        </Card>
      </View>
    </If>
  );
}

export function WhatsAppDeskSheet(props: { open: boolean; onClose: () => void }) {
  return (
    <Sheet
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      closeOnSwipe
      accessibilityLabel={t("whatsapp.title")}
      popupClass="max-h-[92%] rounded-t-(--radius-xl) bg-card"
      backdropClass="bg-black/40"
    >
      <WhatsAppDesk onClose={props.onClose} />
    </Sheet>
  );
}

function WhatsAppDesk(props: { onClose: () => void }) {
  // Loaded on each opening of the sheet: the sends move on their own.
  const desk = resource(({ signal: abort }) => requireApi().admin.whatsapp.desk(abort));

  return (
    <Scroll testID="whatsapp-desk" contentClass="gap-1 p-5 pb-10">
      <View class="mx-auto mb-2 h-1.5 w-10 rounded-full bg-muted" />
      <View class="flex-row items-center justify-between gap-3">
        <Text class="flex-1 text-xl font-semibold text-foreground">{t("whatsapp.title")}</Text>
        <Button
          testID="whatsapp-desk-close"
          onPress={props.onClose}
          class="min-h-11 justify-center rounded-full px-3 active:bg-muted"
        >
          <Text class="text-base font-semibold text-accent-text">{t("whatsapp.close")}</Text>
        </Button>
      </View>
      <If
        when={desk()}
        else={
          <If when={desk.error()} else={<Loading />}>
            <ErrorState error={desk.error()} onRetry={() => void desk.refetch()} />
          </If>
        }
      >
        {(data) => (
          <View>
            <If
              when={data().connection}
              else={
                <Card class="mt-3 gap-2 p-4">
                  <Pill label={t("whatsapp.notConnected")} tone="neutral" />
                  <Text testID="whatsapp-not-connected" class="text-sm text-muted-foreground">
                    {data().configured ? t("whatsapp.connectInSettings") : t("whatsapp.notSetUp")}
                  </Text>
                </Card>
              }
            >
              {(connection) => (
                <View>
                  <Card class="mt-3">
                    <View class="flex-row items-center justify-between gap-3 px-4 py-3">
                      <Text
                        testID="whatsapp-desk-phone"
                        class="text-lg font-semibold text-foreground"
                      >
                        {connection().phone}
                      </Text>
                      <Pill label={t("whatsapp.connected")} tone="success" />
                    </View>
                    <If when={connection().expiresAt}>
                      {(expires) => (
                        <View>
                          <Divider />
                          <Row
                            title={t("whatsapp.expires", {
                              date: formatDateTime(expires(), displayLocale(), timeZone()),
                            })}
                          />
                        </View>
                      )}
                    </If>
                  </Card>

                  <SectionTitle>{t("whatsapp.automations")}</SectionTitle>
                  <Card>
                    <If
                      when={connection().rules.length > 0}
                      else={<Row title={t("whatsapp.noAutomations")} />}
                    >
                      <Each of={connection().rules}>
                        {(rule, index) => (
                          <View>
                            <If when={index() > 0}>
                              <Divider />
                            </If>
                            <Row
                              title={kindLabel(rule().kind)}
                              subtitle={`${rule().templateName} · ${rule().language}`}
                            />
                          </View>
                        )}
                      </Each>
                    </If>
                  </Card>
                </View>
              )}
            </If>

            <SectionTitle>{t("whatsapp.latest")}</SectionTitle>
            <Card>
              <If
                when={data().deliveries.length > 0}
                else={<Row title={t("whatsapp.noDeliveries")} />}
              >
                <Each of={data().deliveries}>
                  {(delivery, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        title={kindLabel(delivery().kind)}
                        subtitle={formatDateTime(
                          delivery().scheduledFor,
                          displayLocale(),
                          timeZone(),
                        )}
                        trailing={
                          <Pill
                            label={deliveryState(delivery()).label}
                            tone={deliveryState(delivery()).tone}
                          />
                        }
                      />
                    </View>
                  )}
                </Each>
              </If>
            </Card>
            <If when={data().deliveries.some((delivery) => delivery.uncertain)}>
              <Text class="px-1 pt-2 text-xs text-muted-foreground">
                {t("whatsapp.uncertainHint")}
              </Text>
            </If>

            <Text class="px-1 pt-4 text-sm text-muted-foreground">{t("whatsapp.manage")}</Text>
          </View>
        )}
      </If>
    </Scroll>
  );
}
